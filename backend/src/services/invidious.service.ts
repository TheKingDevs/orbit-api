import { DangerError, WarningError } from '@errors/index';
import { Logger } from '@utils/logger';
import { validateSafeUrl } from '@utils/urlSecurity.util';
import { readJsonWithLimit } from '@utils/responseLimit.util';

export interface InvidiousStreams {
  title?: string;
  author?: string;
  duration: number;
  thumbnail?: string;
  videoUrl: string;
  audioUrl: string;
  /**
   * Fluxo progressivo único (vídeo+áudio no mesmo arquivo), quando o
   * espelho só devolve esse formato: o chamador baixa uma vez e
   * remonta, em vez de baixar vídeo e áudio separados.
   */
  combinedUrl?: string;
}

const INSTANCES_URL = 'https://api.invidious.io/instances.json';
const INSTANCES_TTL_MS = 60 * 60 * 1000;
const VIDEO_TIMEOUT_MS = 8_000;
// Corrida curta e respeitosa com os espelhos públicos: poucos hosts
// por pedido, cancelamento real de quem perde e cache de fluxos
// abaixo — nada de varrer a lista inteira a cada play.
const MAX_MIRROR_HOSTS = 3;
const STREAMS_CACHE_TTL_MS = 5 * 60 * 1000;
const STREAMS_CACHE_MAX = 100;

// Itags de vídeo separado (só vídeo, sem áudio): H.264 em MP4, do
// maior para o menor, cobrindo todo o teto público de qualidade
// (1080 incluído — antes o caminho alternativo parava em 720 e o
// quality=1080 era ignorado justo nele). Áudio: AAC em MP4 primeiro
// (140), depois Opus em WebM, que a conversão para MP3 aceita igual.
const VIDEO_ITAGS = [137, 136, 135, 134, 133, 160];
const VIDEO_ITAG_HEIGHTS: Record<number, number> = {
  137: 1080, 136: 720, 135: 480, 134: 360, 133: 240, 160: 144
};
const AUDIO_ITAGS = [140, 251, 250, 249, 139];
// Progressivo combinado (vídeo+áudio): reserva quando não há fluxo
// separado, respeitando o mesmo teto de altura.
const COMBINED_ITAGS = [22, 18];
const COMBINED_ITAG_HEIGHTS: Record<number, number> = { 22: 720, 18: 360 };

let cachedInstances: { at: number; hosts: string[] } | null = null;
const streamsCache = new Map<string, { at: number; streams: InvidiousStreams }>();

/** Invalida os fluxos cacheados de um vídeo (download falhou: resolve de novo). */
export function clearMirrorStreamsCache(videoId: string): void {
  for (const key of streamsCache.keys()) {
    if (key.startsWith(`${videoId}|`)) streamsCache.delete(key);
  }
}

/** Limpa os caches do espelho (testes e troca de comportamento). */
export function clearMirrorCaches(): void {
  cachedInstances = null;
  streamsCache.clear();
}

/** Host de espelho vem de lista remota: só nome DNS simples, sem
 * userinfo, porta ou caminho — senão a interpolação na URL viraria SSRF. */
export function isValidMirrorHost(host: unknown): host is string {
  return typeof host === 'string'
    && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i.test(host);
}

/**
 * Espelhos utilizáveis da lista pública oficial: só os que declaram
 * a API ligada (api=true) em HTTPS. O monitor de disponibilidade
 * ordena, mas não exclui: ele atrasa em relação à realidade e, com
 * a lista atual enxuta, excluir quem ele marca como fora deixava
 * zero espelhos — justamente o único com API ligada respondia e era
 * descartado, e o caminho alternativo morria antes de tentar.
 * Quem está marcado como fora vai para o fim da fila, não some.
 */
export function parseMirrorInstances(data: unknown): string[] {
  if (!Array.isArray(data)) return [];
  const hosts: Array<{ host: string; uptime: number; down: boolean }> = [];
  for (const entry of data) {
    if (!Array.isArray(entry) || entry.length < 2) continue;
    const [host, info] = entry as [unknown, any];
    if (!isValidMirrorHost(host)) continue;
    if (!info || typeof info !== 'object') continue;
    if (info.api !== true || info.type !== 'https') continue;
    const monitor = info.monitor as any;
    hosts.push({
      host,
      uptime: typeof monitor?.uptime === 'number' ? monitor.uptime : 0,
      down: monitor?.down === true
    });
  }
  hosts.sort((a, b) => Number(a.down) - Number(b.down) || b.uptime - a.uptime);
  return hosts.slice(0, MAX_MIRROR_HOSTS).map(item => item.host);
}

async function discoverInstances(signal?: AbortSignal): Promise<string[]> {
  if (cachedInstances && Date.now() - cachedInstances.at < INSTANCES_TTL_MS) {
    return cachedInstances.hosts;
  }

  try {
    const response = await fetch(INSTANCES_URL, {
      headers: { Accept: 'application/json' },
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(5_000)]) : AbortSignal.timeout(5_000)
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await readJsonWithLimit(response, 2 * 1024 * 1024);
    const list = parseMirrorInstances(data);
    if (list.length > 0) cachedInstances = { at: Date.now(), hosts: list };
    return list;
  } catch (error) {
    if (signal?.aborted) throw error;
    Logger.warning('Não foi possível listar os espelhos públicos de vídeo.', 'YouTubeFallback');
    // Reaproveita a última lista conhecida, se houver.
    return cachedInstances?.hosts ?? [];
  }
}

function pickThumbnail(data: any, videoId: string): string | undefined {
  const thumbs = Array.isArray(data?.videoThumbnails) ? data.videoThumbnails : [];
  const best = thumbs
    .filter((t: any) => typeof t?.url === 'string')
    .sort((a: any, b: any) => (b.width || 0) - (a.width || 0))[0];
  if (best) {
    const url = String(best.url);
    return url.startsWith('http') ? url : `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
  }
  return `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
}

/**
 * Escolha dos fluxos de uma resposta do espelho (exportada para
 * testes): vídeo separado dentro do teto pedido + áudio, ou o
 * progressivo combinado como reserva. Sem fluxo utilizável, null —
 * o próximo espelho da corrida pode ter.
 */
export function pickMirrorStreams(
  data: any,
  videoId: string,
  options: { audioOnly?: boolean; maxHeight?: number } = {}
): InvidiousStreams | null {
  const adaptive = Array.isArray(data?.adaptiveFormats) ? data.adaptiveFormats : [];
  const combinedFormats = Array.isArray(data?.formatStreams) ? data.formatStreams : [];
  const withinCeiling = (height: number) =>
    options.maxHeight === undefined || height <= options.maxHeight;
  const byItag = (formats: any[], itags: number[], heights?: Record<number, number>) =>
    itags
      .filter(itag => !heights || withinCeiling(heights[itag]))
      .map(itag => formats.find((f: any) => Number(f?.itag) === itag && typeof f?.url === 'string'))
      .find(Boolean);

  const audio = byItag(adaptive, AUDIO_ITAGS);
  const video = options.audioOnly ? undefined : byItag(adaptive, VIDEO_ITAGS, VIDEO_ITAG_HEIGHTS);
  const combined = options.audioOnly
    ? undefined
    : byItag(combinedFormats, COMBINED_ITAGS, COMBINED_ITAG_HEIGHTS);

  if (!audio && !combined) return null;
  if (!options.audioOnly && !video && !combined) return null;

  const duration = Number(data?.lengthSeconds);
  return {
    title: typeof data?.title === 'string' ? data.title : undefined,
    author: typeof data?.author === 'string' ? data.author : undefined,
    duration: Number.isFinite(duration) && duration > 0 ? duration : 0,
    thumbnail: pickThumbnail(data, videoId),
    videoUrl: video ? validateSafeUrl(String(video.url)) : '',
    audioUrl: audio ? validateSafeUrl(String(audio.url)) : '',
    ...(combined && !video ? { combinedUrl: validateSafeUrl(String(combined.url)) } : {})
  };
}

/**
 * Espelho público de vídeos (gratuito, sem chave, sem conta), usado
 * como fallback quando o extrator local não consegue resolver o vídeo
 * do YouTube (resposta sem formatos reproduzíveis a partir de IPs de
 * nuvem). Os fluxos vêm proxificados pelo próprio espelho
 * (local=true): a URL direta da origem é assinada para a rede de
 * quem resolveu e pode ser recusada quando baixada daqui — pelo
 * espelho, quem fala com a origem é ele, e daqui só se baixa dele.
 */
class InvidiousService {
  async getStreams(
    videoId: string,
    signal?: AbortSignal,
    options: { audioOnly?: boolean; maxHeight?: number; proxied?: boolean } = {}
  ): Promise<InvidiousStreams> {
    const cacheKey = `${videoId}|${options.audioOnly ? 'audio' : 'video'}|${options.maxHeight ?? ''}|${options.proxied === false ? 'direto' : 'proxificado'}`;
    const cached = streamsCache.get(cacheKey);
    if (cached && Date.now() - cached.at < STREAMS_CACHE_TTL_MS) return cached.streams;

    const hosts = await discoverInstances(signal);
    if (hosts.length === 0) {
      throw new DangerError('Não foi possível obter esta mídia agora. Tente novamente mais tarde.', 502);
    }

    // Espelhos em paralelo: em sequência, cada um lento somava o
    // tempo limite inteiro antes do próximo ser tentado.
    // Cancelamento real: quem perde a corrida é abortado na hora,
    // sem continuar baixando em segundo plano.
    const controllers = hosts.map(() => new AbortController());
    const onAbort = () => controllers.forEach(c => c.abort());
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    const attempts = hosts.map(async (host, index): Promise<InvidiousStreams> => {
      const fetchStreams = async (local: boolean): Promise<InvidiousStreams | null> => {
        const response = await fetch(
          `https://${host}/api/v1/videos/${encodeURIComponent(videoId)}${local ? '?local=true' : ''}`,
          {
            headers: { Accept: 'application/json' },
            signal: AbortSignal.any([controllers[index].signal, AbortSignal.timeout(VIDEO_TIMEOUT_MS)])
          }
        );
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = (await readJsonWithLimit(response, 2 * 1024 * 1024)) as any;
        return pickMirrorStreams(data, videoId, options);
      };
      // Proxificado primeiro; resposta vazia do espelho (acontece de
      // forma intermitente) tenta a leitura direta dele antes de
      // desistir deste host. Quem pede direto (retentativa depois
      // de o proxificado recusar o download) vai só no direto.
      const streams = options.proxied === false
        ? await fetchStreams(false)
        : await fetchStreams(true) ?? await fetchStreams(false);
      if (!streams) throw new Error('Espelho sem fluxos de vídeo/áudio.');
      return streams;
    });
    try {
      const winner = await Promise.any(attempts);
      controllers.forEach(c => c.abort());
      if (streamsCache.size >= STREAMS_CACHE_MAX) {
        const oldest = streamsCache.keys().next().value;
        if (oldest) streamsCache.delete(oldest);
      }
      streamsCache.set(cacheKey, { at: Date.now(), streams: winner });
      return winner;
    } catch (error) {
      controllers.forEach(c => c.abort());
      if (signal?.aborted) throw error;
      Logger.warning(
        `Nenhum espelho público devolveu os fluxos (${hosts.length} tentados).`,
        'YouTubeFallback'
      );
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
    throw new WarningError(
      'Não foi possível obter esta mídia agora. Tente novamente mais tarde.',
      502
    );
  }
}

export const invidiousService = new InvidiousService();
