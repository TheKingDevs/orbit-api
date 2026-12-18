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
}

const INSTANCES_URL = 'https://api.invidious.io/instances.json';
const INSTANCES_TTL_MS = 60 * 60 * 1000;
const VIDEO_TIMEOUT_MS = 6_000;
const MAX_MIRROR_HOSTS = 5;

// Itags de vídeo progressivo separado (só vídeo, sem áudio): h264 em
// MP4 até 720p, do maior para o menor. Áudio: AAC em MP4 (itag 140).
const VIDEO_ITAGS = [136, 135, 134, 133];
const VIDEO_ITAG_HEIGHTS: Record<number, number> = { 136: 720, 135: 480, 134: 360, 133: 240 };
const AUDIO_ITAG = 140;

let cachedInstances: { at: number; hosts: string[] } | null = null;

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
    const hosts: Array<{ host: string; uptime: number }> = [];
    if (Array.isArray(data)) {
      for (const entry of data) {
        if (!Array.isArray(entry) || entry.length < 2) continue;
        const [host, info] = entry as [unknown, any];
        if (!isValidMirrorHost(host)) continue;
        if (!info || typeof info !== 'object') continue;
        if (info.api !== true || info.type !== 'https') continue;
        const monitor = info.monitor as any;
        if (!monitor || monitor.down === true) continue;
        const uptime = typeof monitor.uptime === 'number' ? monitor.uptime : 0;
        if (uptime < 90) continue;
        hosts.push({ host, uptime });
      }
    }
    hosts.sort((a, b) => b.uptime - a.uptime);
    const list = hosts.slice(0, MAX_MIRROR_HOSTS).map(item => item.host);
    if (list.length > 0) cachedInstances = { at: Date.now(), hosts: list };
    return list;
  } catch (error) {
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
 * Espelho público de vídeos (gratuito, sem chave, sem conta), usado
 * como fallback quando o extrator local não consegue resolver o vídeo
 * do YouTube (resposta sem formatos reproduzíveis a partir de IPs de
 * nuvem). Devolve as URLs diretas dos fluxos de vídeo (720p ou menos)
 * e de áudio, além dos metadados.
 */
/** Host de espelho vem de lista remota: só nome DNS simples, sem
 * userinfo, porta ou caminho — senão a interpolação na URL viraria SSRF. */
export function isValidMirrorHost(host: unknown): host is string {
  return typeof host === 'string'
    && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i.test(host);
}

class InvidiousService {
  async getStreams(
    videoId: string,
    signal?: AbortSignal,
    options: { audioOnly?: boolean; maxHeight?: number } = {}
  ): Promise<InvidiousStreams> {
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
      const response = await fetch(`https://${host}/api/v1/videos/${encodeURIComponent(videoId)}`, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.any([controllers[index].signal, AbortSignal.timeout(VIDEO_TIMEOUT_MS)])
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = (await readJsonWithLimit(response, 2 * 1024 * 1024)) as any;
      const adaptive = Array.isArray(data?.adaptiveFormats) ? data.adaptiveFormats : [];
      const video = VIDEO_ITAGS
        // Qualidade pedida é teto também no caminho alternativo:
        // nenhum fluxo acima dela entra.
        .filter(itag => options.maxHeight === undefined || VIDEO_ITAG_HEIGHTS[itag] <= options.maxHeight)
        .map(itag => adaptive.find((f: any) => Number(f?.itag) === itag && typeof f?.url === 'string'))
        .find(Boolean);
      const audio = adaptive.find((f: any) => Number(f?.itag) === AUDIO_ITAG && typeof f?.url === 'string');
      if (!audio || (!video && !options.audioOnly)) {
        throw new Error('Espelho sem fluxos de vídeo/áudio.');
      }
      return {
        title: typeof data.title === 'string' ? data.title : undefined,
        author: typeof data.author === 'string' ? data.author : undefined,
        duration: typeof data.lengthSeconds === 'number' ? data.lengthSeconds : 0,
        thumbnail: pickThumbnail(data, videoId),
        videoUrl: video ? validateSafeUrl(String(video.url)) : '',
        audioUrl: validateSafeUrl(String(audio.url))
      };
    });
    try {
      const winner = await Promise.any(attempts);
      controllers.forEach(c => c.abort());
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
