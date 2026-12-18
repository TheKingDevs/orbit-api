import { existsSync } from 'node:fs';
import { DangerError, WarningError } from '@errors/index';
import { Logger } from '@utils/logger';
import { runHeavyWork } from '@utils/heavyWork.util';
import { runCommand, resolveBin } from '@utils/subprocess.util';
import { extractorTimeoutMs } from '@utils/timeout.util';
import type { MediaMetadata, ResolvedMedia } from '@interface/IDownload';

export interface YouTubeSearchResult {
  videoId: string;
  title: string;
  duration: number;
}

const YTDLP_BIN = resolveBin('YTDLP_BIN', '/opt/orbit-python/bin/yt-dlp', 'yt-dlp');
const GALLERYDL_BIN = resolveBin('GALLERYDL_BIN', '/opt/orbit-python/bin/gallery-dl', 'gallery-dl');
// Em ambientes com interceptação TLS no egresso (ex.: sandbox de testes),
// a verificação de certificado do yt-dlp falha porque ele usa seu próprio
// pacote de CAs. Só ative em ambiente controlado; em produção fica desligado.
const NO_CHECK_CERTIFICATES = process.env.YTDLP_NO_CHECK_CERTIFICATES === 'true';

/**
 * Seletor do vídeo com som (exportado para testes): até 720p em
 * H.264/MP4, preferindo a lista de fragmentos (HLS) — os fragmentos
 * baixam em paralelo e escapam do estrangulamento da conexão única,
 * então 720p sai no mesmo tempo que o antigo 480p por HTTPS.
 * Sem fluxo em fragmentos, cai para o mesmo teto por HTTPS.
 */
/** Áudio AAC preferindo fragmentos paralelos (mais rápido medido). */
// Prévia curta nunca é a faixa: algumas faixas só expõem um trecho
// de ~30s para quem não assina o serviço, marcado com o sufixo
// _preview no identificador do formato. Sem excluir, o seletor
// entregava esse trecho como se fosse a faixa completa. Havendo
// formato completo ao lado da prévia, ele é o escolhido; havendo só
// prévia, a extração falha e quem chama recusa com a causa certa.
export const AUDIO_SELECTOR =
  'ba[ext=m4a][protocol*=m3u8][format_id!*=_preview]'
  + '/ba[ext=m4a][abr<=160][format_id!*=_preview]'
  + '/ba[ext=m4a][format_id!*=_preview]'
  + '/ba[format_id!*=_preview]/b[format_id!*=_preview]';

/** Formato de prévia curta (trecho), nunca a mídia completa. */
export function isPreviewFormatId(formatId: unknown): boolean {
  return typeof formatId === 'string' && /_preview(?:$|_)/i.test(formatId);
}

export const VIDEO_720_SELECTOR =
  'bv*[ext=mp4][height<=720][vcodec^=avc1][protocol*=m3u8]'
  + '/bv*[ext=mp4][height<=720][vcodec^=avc1]'
  + '/bv*[ext=mp4][height<=720]/b[ext=mp4]/b';

/**
 * Seletor de vídeo com teto de altura pedido (quality): mesma ordem
 * do padrão, mas nenhuma reserva passa do teto — qualidade pedida é
 * contrato, não sugestão trocada em silêncio.
 */
export function videoSelector(maxHeight: number): string {
  if (maxHeight === 720) return VIDEO_720_SELECTOR;
  return `bv*[ext=mp4][height<=${maxHeight}][vcodec^=avc1][protocol*=m3u8]`
    + `/bv*[ext=mp4][height<=${maxHeight}][vcodec^=avc1]`
    + `/bv*[ext=mp4][height<=${maxHeight}]/b[ext=mp4][height<=${maxHeight}]/b[height<=${maxHeight}]`;
}

function safeHostname(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function isYouTubeUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return /(?:^|\.)youtube\.com$/.test(host) || /(?:^|\.)youtu\.be$/.test(host) || /(?:^|\.)music\.youtube\.com$/.test(host);
  } catch {
    return false;
  }
}

function baseArgs(url: string, playerClient: string = 'default'): string[] {
  // SoundCloud guarda a identificação pública da leitura em cache:
  // sem ela, cada faixa relê a página principal e o pacote de
  // scripts antes de começar (medido: extração de ~14s para ~5s).
  const isSoundCloud = /(?:^|\.)soundcloud\.com$/i.test(safeHostname(url));
  const args: string[] = [
    '--ignore-config',
    ...(isSoundCloud ? [] : ['--no-cache-dir']),
    '--no-playlist', '--no-warnings', '--socket-timeout', '10'
  ];
  if (NO_CHECK_CERTIFICATES) args.push('--no-check-certificates');
  // Um cliente por extração: combiná-los misturava os formatos dos
  // dois e o seletor escolhia o fluxo cuja URL é recusada (403) na
  // hora de baixar. O padrão devolve os formatos adaptativos
  // (incluindo as listas HLS, que baixam em fragmentos paralelos);
  // quando a origem recusa a extração a partir de IP de nuvem, a
  // retentativa usa o cliente alternativo sozinho, em sequência.
  if (isYouTubeUrl(url)) args.push('--extractor-args', `youtube:player_client=${playerClient}`);
  return args;
}

/**
 * Clientes tentados na corrida (nunca misturados na mesma extração):
 * o padrão, o alternativo que costuma escapar da recusa por IP de
 * nuvem e, por último, o de TV incorporada — entra só se os dois
 * primeiros falharem ou demorarem (hedge), então não soma tempo no
 * caminho que já funciona, mas salva o pedido quando a origem
 * recusa os dois primeiros a partir deste servidor.
 */
export const YOUTUBE_PLAYER_CLIENTS = ['default', 'android_vr', 'tv_embedded'] as const;

/**
 * Causa real de uma falha de extração, para o registro interno: a
 * última linha de erro, sem URLs assinadas nem parâmetros. Sem isso
 * o log só dizia "falhou" e a causa (bloqueio por IP de nuvem,
 * formato indisponível, rede) ficava invisível em produção.
 */
export function extractorFailureReason(stderr: string): string {
  const lines = stderr.split('\n').map(line => line.trim()).filter(Boolean);
  const errorLine = [...lines].reverse().find(line => /ERROR/i.test(line)) ?? lines[lines.length - 1];
  if (!errorLine) return 'sem detalhe do extrator';
  return errorLine
    .replace(/https?:\/\/\S+/g, '[url]')
    .replace(/\s+/g, ' ')
    .slice(0, 220);
}

export type ExtractorFailureKind = 'definitive' | 'extraction' | 'conversion' | 'unknown';

/**
 * Classifica a falha do extrator para decidir se vale repetir:
 * - definitiva: o conteúdo não existe, é privado ou não tem a mídia
 *   pedida — repetir com outro cliente devolve o mesmo erro e só
 *   soma segundos (medido: foto pedida como vídeo levava 12s, com
 *   duas extrações idênticas, antes do 422);
 * - extração/download: a origem recusou a leitura ou a entrega —
 *   repetir a mesma extração em outro formato também falha;
 * - conversão: o arquivo baixou e a montagem/conversão falhou — aí
 *   sim outro caminho de formato pode salvar.
 */
export function extractorFailureKind(stderr: string): ExtractorFailureKind {
  const text = stderr.toLowerCase();
  if (
    /http error 404|http error 410|there is no video|no video in this post|no media found|video unavailable|private video|this video is private|removed by the uploader|account.*terminated|does not exist|page not found|post not found|drm protected|geo.?restrict|not available in your country/.test(text)
    && !/http error 403|http error 429/.test(text)
  ) return 'definitive';
  if (/postprocess|conversion failed|ffmpeg|invalid data found|moov atom|unable to convert|error opening output/.test(text)) {
    return 'conversion';
  }
  if (/unable to download|http error|403|429|timed out|timeout|connection|network|ssl|certificate|sign in|bot|rate.?limit|throttl|requested format is not available/.test(text)) {
    return 'extraction';
  }
  return 'unknown';
}

export type ExtractorFailureDetail = 'drm' | 'format-unavailable';

/** Erro de download com a classificação da falha anexada. */
function downloadFailure(message: string, stderr: string): WarningError {
  const error = new WarningError(message, 502) as WarningError & {
    failureKind?: ExtractorFailureKind;
    failureDetail?: ExtractorFailureDetail;
  };
  error.failureKind = extractorFailureKind(stderr);
  // Detalhe para quem chama traduzir a causa sem expor o extrator:
  // faixa protegida ou só com prévia (nenhum formato completo
  // disponível) não é falha passageira de rede.
  if (/drm protected/i.test(stderr)) error.failureDetail = 'drm';
  else if (/requested format is not available/i.test(stderr)) error.failureDetail = 'format-unavailable';
  return error;
}

/** Detalhe da falha do extrator, quando ele muda a resposta ao usuário. */
export function extractorFailureDetailOf(error: unknown): ExtractorFailureDetail | undefined {
  return (error as { failureDetail?: ExtractorFailureDetail } | null)?.failureDetail;
}

function failureKindOf(error: unknown): ExtractorFailureKind | undefined {
  return (error as { failureKind?: ExtractorFailureKind } | null)?.failureKind;
}

function parseDumpedJson(stdout: string): any {
  const text = stdout.trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    // yt-dlp pode imprimir avisos antes do JSON; tenta a última linha JSON.
    const lines = text.split('\n').reverse();
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.startsWith('{')) {
        try { return JSON.parse(trimmed); } catch { /* continua */ }
      }
    }
    return null;
  }
}

export interface AudioFormatChoice {
  url: string;
  ext?: string;
  audioOnly: boolean;
  hasAudio: boolean;
  protocol?: string;
  /** Verdadeiro quando o arquivo escolhido já traz faixa de áudio. */
  hasAudio?: boolean;
  /**
   * Verdadeiro quando só há fluxos separados (vídeo sem som + áudio
   * à parte): entregar a URL do vídeo sozinha geraria um arquivo mudo,
   * então o chamador precisa baixar e montar os dois fluxos.
   */
  needsMux?: boolean;
}

/** Menor lado do quadro (a resolução "de verdade" em vídeo vertical). */
function shortSide(format: any): number {
  const width = Number(format?.width) || 0;
  const height = Number(format?.height) || 0;
  if (width > 0 && height > 0) return Math.min(width, height);
  return Math.max(width, height);
}

function hasKnownCodec(value: unknown): boolean {
  return typeof value === 'string' && value.length > 0 && value !== 'none';
}

/** Escolha de formato (exportada para testes direcionados). */
export function pickFormat(data: any, kind: 'video' | 'audio'): AudioFormatChoice | undefined {
  const formats = Array.isArray(data?.formats) ? data.formats : [];
  const withUrl = formats.filter((format: any) => typeof format?.url === 'string' && /^https:\/\//i.test(format.url));

  if (kind === 'video') {
    // Vídeo precisa sair COM som. As origens entregam três famílias:
    // 1) progressivo combinado (vídeo+áudio no mesmo arquivo);
    // 2) progressivo sem codecs declarados (sd/hd, 1/2/3) — também
    //    combinado, só não declara os codecs;
    // 3) fluxos adaptativos separados: vídeo mudo + áudio à parte.
    // A escolha antiga pegava o maior fluxo da família 3 e o arquivo
    // saía sem áudio. Agora: combinado de boa resolução primeiro,
    // depois o progressivo sem codecs, e só então o fluxo separado
    // marcado para montagem com o áudio.
    const mp4 = withUrl.filter((format: any) => format.ext === 'mp4' && (!shortSide(format) || shortSide(format) <= 1080));
    const pool = mp4.length > 0 ? mp4 : withUrl;

    // Codec compatível (H.264 + AAC) de qualidade mediana ou melhor
    // ganha de variante maior em codec de compatibilidade ruim
    // (ex.: VP9 dentro de MP4, que muitos tocadores recusam).
    const isCompatible = (format: any) =>
      /^(?:avc1|h264)/i.test(String(format.vcodec)) && /^(?:mp4a|aac)/i.test(String(format.acodec));
    const combined = pool
      .filter((format: any) => hasKnownCodec(format.vcodec) && hasKnownCodec(format.acodec))
      .sort((a: any, b: any) => {
        const compatA = isCompatible(a) && shortSide(a) >= 480 ? 1 : 0;
        const compatB = isCompatible(b) && shortSide(b) >= 480 ? 1 : 0;
        return compatB - compatA || shortSide(b) - shortSide(a);
      });
    // Sem qualidade declarada, a lista vem da pior para a melhor:
    // o desempate pelo índice original escolhe a última (maior).
    const progressiveUnknown = pool
      .map((format: any, index: number) => ({ format, index }))
      .filter(({ format }: any) => !hasKnownCodec(format.vcodec) && !hasKnownCodec(format.acodec)
        && format.vcodec !== 'none' && format.acodec !== 'none')
      .sort((a: any, b: any) => (Number(b.format.quality) || 0) - (Number(a.format.quality) || 0)
        || (Number(b.format.tbr) || 0) - (Number(a.format.tbr) || 0)
        || b.index - a.index)
      .map(({ format }: any) => format);
    const videoOnly = pool
      .filter((format: any) => hasKnownCodec(format.vcodec) && !hasKnownCodec(format.acodec))
      .sort((a: any, b: any) => {
        const compatA = /^(?:avc1|h264)/i.test(String(a.vcodec)) && shortSide(a) >= 480 ? 1 : 0;
        const compatB = /^(?:avc1|h264)/i.test(String(b.vcodec)) && shortSide(b) >= 480 ? 1 : 0;
        return compatB - compatA || shortSide(b) - shortSide(a);
      });
    const separateAudio = withUrl.some(
      (format: any) => hasKnownCodec(format.acodec) && !hasKnownCodec(format.vcodec)
    );

    // Combinado em 720p+ (lado menor) dispensa montagem. Combinado
    // fraco (ex.: 360p) perde para montar o fluxo adaptativo maior.
    if (combined[0] && (shortSide(combined[0]) >= 720 || (!progressiveUnknown[0] && !videoOnly[0]))) {
      return { url: combined[0].url, ext: combined[0].ext, audioOnly: false, protocol: combined[0].protocol, hasAudio: true };
    }
    if (progressiveUnknown[0]) {
      const best = progressiveUnknown[0];
      return { url: best.url, ext: best.ext, audioOnly: false, protocol: best.protocol, hasAudio: true };
    }
    if (videoOnly[0] && separateAudio) {
      const best = videoOnly[0];
      return {
        url: best.url, ext: best.ext, audioOnly: false, protocol: best.protocol,
        hasAudio: false, needsMux: true
      };
    }
    const fallback = combined[0] ?? videoOnly[0] ?? pool[0] ?? withUrl[0];
    return fallback
      ? {
          url: fallback.url, ext: fallback.ext, audioOnly: false, protocol: fallback.protocol,
          hasAudio: hasKnownCodec(fallback.acodec)
        }
      : undefined;
  }

  // Áudio: prefere formatos só de áudio, e entre eles os de maior
  // compatibilidade (mp3/m4a) antes de opus/webm; um formato combinado
  // (vídeo+áudio, ex.: mp4 progressivo) só serve para baixar e extrair
  // o áudio, nunca para entrega por referência — audioOnly marca isso.
  const withAudio = withUrl.filter(
    (format: any) => format.acodec && format.acodec !== 'none' && !isPreviewFormatId(format.format_id)
  );
  const audioOnly = withAudio.filter((format: any) => !format.vcodec || format.vcodec === 'none');
  const universal = (list: any[]) => list.filter((format: any) => format.ext === 'mp3' || format.ext === 'm4a');
  const byAbr = (a: any, b: any) => (b.abr || 0) - (a.abr || 0);
  const candidates = [
    ...[...universal(audioOnly)].sort(byAbr),
    ...[...audioOnly].sort(byAbr),
    ...[...withAudio].sort(byAbr)
  ];
  const best = candidates[0] ?? withUrl.find((format: any) => !isPreviewFormatId(format.format_id));
  if (!best) return undefined;
  return {
    url: best.url,
    ext: best.ext,
    audioOnly: !best.vcodec || best.vcodec === 'none',
    hasAudio: Boolean(best.acodec && best.acodec !== 'none'),
    protocol: best.protocol
  };
}

function toMetadata(data: any): MediaMetadata {
  return {
    title: typeof data?.title === 'string' ? data.title : undefined,
    duration: typeof data?.duration === 'number' ? data.duration : 0,
    author: typeof data?.uploader === 'string' ? data.uploader : typeof data?.channel === 'string' ? data.channel : undefined,
    thumbnail: typeof data?.thumbnail === 'string' ? data.thumbnail : undefined
  };
}

/**
 * Extrator local por linha de comando (sem chave, sem conta, sem cota).
 * Resolve a URL direta de mídia (sem baixar) ou baixa o áudio para um
 * arquivo local. Usado para Facebook, SoundCloud, vídeo do Instagram e
 * como fallback de Pinterest/CapCut.
 */
export interface AudioDownloadOptions {
  /** Prazo total (ms) somando todas as tentativas e o fallback. */
  deadlineMs?: number;
  signal?: AbortSignal;
  /** Grava o JSON de metadados ao lado do arquivo (uma extração só). */
  writeInfoJson?: boolean;
  /** Teto de altura do vídeo pedido (quality); padrão 720. */
  maxHeight?: number;
  /** Bitrate do MP3 pedido (quality), em kbps. */
  audioBitrateKbps?: number;
}

function clientsFor(url: string, attempts: number): string[] {
  if (!isYouTubeUrl(url)) return Array.from({ length: attempts }, () => 'default');
  const sequence = [...YOUTUBE_PLAYER_CLIENTS, YOUTUBE_PLAYER_CLIENTS[0]];
  return sequence.slice(0, attempts);
}

class YtDlpService {


  /**
   * Tentativas em paralelo (segunda entra após um atraso curto se a
   * primeira não respondeu) com cancelamento real: quem perde é
   * abortado e o processo filho morre, sem vazar CPU/rede. Só falha
   * quando todas falham; erro definitivo encerra na hora.
   */
  private async raceClients<T>(
    attempts: Array<(signal: AbortSignal) => Promise<T>>,
    signal?: AbortSignal,
    hedgeMs = 4_000
  ): Promise<T> {
    const controllers = attempts.map(() => new AbortController());
    const onExternalAbort = () => controllers.forEach(c => c.abort());
    if (signal?.aborted) onExternalAbort();
    else signal?.addEventListener('abort', onExternalAbort, { once: true });
    try {
      return await new Promise<T>((resolvePromise, rejectPromise) => {
        let settled = false;
        let failures = 0;
        const launched = attempts.map(() => false);
        let lastError: unknown = null;
        const timers: ReturnType<typeof setTimeout>[] = [];
        const launch = (index: number) => {
          if (settled || launched[index]) return;
          launched[index] = true;
          attempts[index](controllers[index].signal).then(
            value => {
              if (settled) return;
              settled = true;
              timers.forEach(clearTimeout);
              controllers.forEach((c, i) => { if (i !== index) c.abort(); });
              resolvePromise(value);
            },
            error => {
              if (settled) return;
              if (signal?.aborted) {
                settled = true;
                timers.forEach(clearTimeout);
                rejectPromise(error);
                return;
              }
              failures += 1;
              lastError = error;
              if (failureKindOf(error) === 'definitive') {
                settled = true;
                timers.forEach(clearTimeout);
                controllers.forEach(c => c.abort());
                rejectPromise(error);
                return;
              }
              if (failures >= launched.filter(Boolean).length && launched.every(Boolean)) {
                settled = true;
                timers.forEach(clearTimeout);
                rejectPromise(lastError);
              } else {
                // Falha rápida libera a próxima tentativa já, sem
                // esperar o atraso do hedge.
                const next = launched.findIndex(done => !done);
                if (next >= 0) launch(next);
              }
            }
          );
        };
        launch(0);
        for (let i = 1; i < attempts.length; i += 1) {
          const timer = setTimeout(() => launch(i), hedgeMs * i);
          timer.unref?.();
          timers.push(timer);
        }
      });
    } finally {
      signal?.removeEventListener('abort', onExternalAbort);
    }
  }


  /**
   * Corrida de clientes gravando em arquivos separados: o vencedor é
   * renomeado para o destino e os arquivos dos perdedores (abortados)
   * são removidos. Fora do YouTube não há clientes alternativos, então
   * roda uma tentativa por vez sem duplicar o download.
   */
  private async raceFileAttempts(
    url: string,
    outputPath: string,
    options: AudioDownloadOptions,
    once: (client: string, tryPath: string, signal: AbortSignal) => Promise<string>
  ): Promise<string> {
    const { renameSync, unlinkSync } = await import('node:fs');
    // Fora do YouTube não há cliente alternativo: repetir a mesma
    // extração idêntica só queimava o prazo até o erro de tempo.
    const clients = isYouTubeUrl(url) ? [...YOUTUBE_PLAYER_CLIENTS] : ['default'];
    const tryPathFor = (index: number) => outputPath.replace(/(\.[a-z0-9]+)$/i, `.try${index}$1`);
    const cleanupTry = (index: number) => {
      for (const suffix of ['', '.info.json', '.part']) {
        try { unlinkSync(`${tryPathFor(index)}${suffix}`); } catch { /* já removido */ }
      }
      try { unlinkSync(tryPathFor(index).replace(/\.[a-z0-9]+$/i, '.info.json')); } catch { /* idem */ }
    };
    const finish = (produced: string, index: number): string => {
      const ext = produced.match(/\.[a-z0-9]+$/i)?.[0] ?? '';
      const finalPath = outputPath.toLowerCase().endsWith(ext.toLowerCase()) ? outputPath : `${outputPath}${ext}`;
      if (produced !== finalPath) renameSync(produced, finalPath);
      const tryInfo = tryPathFor(index).replace(/\.[a-z0-9]+$/i, '.info.json');
      const finalInfo = finalPath.replace(/\.[a-z0-9]+$/i, '.info.json');
      try { renameSync(tryInfo, finalInfo); } catch { /* sem metadados */ }
      clients.forEach((_, i) => { if (i !== index) cleanupTry(i); });
      return finalPath;
    };
    const wrapError = (error: unknown): unknown => {
      if (error instanceof Error && error.name === 'AbortError') return error;
      if (error && typeof error === 'object' && 'statusCode' in error) return error;
      const wrapped = new WarningError('Não foi possível baixar a mídia deste link agora.', 502) as WarningError & { failureKind?: string };
      wrapped.failureKind = 'extraction';
      return wrapped;
    };
    if (!isYouTubeUrl(url)) {
      let lastError: unknown = null;
      for (let i = 0; i < clients.length; i += 1) {
        try {
          const produced = await once(clients[i], tryPathFor(i), options.signal ?? new AbortController().signal);
          return finish(produced, i);
        } catch (error) {
          cleanupTry(i);
          if (error instanceof Error && error.name === 'AbortError') throw error;
          lastError = wrapError(error);
          if (failureKindOf(error) === 'definitive') break;
        }
      }
      throw lastError;
    }
    try {
      const { produced, index } = await this.raceClients(
        clients.map((client, index) => async (signal: AbortSignal) => ({
          produced: await once(client, tryPathFor(index), signal),
          index
        })),
        options.signal,
        6_000
      );
      return finish(produced, index);
    } catch (error) {
      clients.forEach((_, i) => cleanupTry(i));
      throw wrapError(error);
    }
  }

  async resolve(url: string, kind: 'video' | 'audio', signal?: AbortSignal): Promise<ResolvedMedia> {
    return runHeavyWork(1, async () => {
      // A resposta do YouTube varia por requisição a partir de IPs de
      // nuvem (às vezes sem formatos reproduzíveis): retenta a extração
      // poucas vezes antes de desistir.
      if (isYouTubeUrl(url)) {
        // Clientes em paralelo com cancelamento real do perdedor:
        // em série, cada recusa somava o tempo inteiro da extração.
        return this.raceClients(
          YOUTUBE_PLAYER_CLIENTS.map(client => (attemptSignal: AbortSignal) =>
            this.resolveOnce(url, kind, client, attemptSignal)),
          signal
        );
      }
      try {
        return await this.resolveOnce(url, kind, 'default', signal);
      } catch (error) {
        if (failureKindOf(error) === 'definitive') throw error;
        // Tempo limite sob carga não melhora repetindo na hora: a
        // segunda extração segurava o orçamento global por outro
        // ciclo inteiro e empurrava quem esperava na fila para o
        // 429. Falha rápida (recusa passageira da origem) ainda
        // repete uma vez; estouro de prazo responde já.
        if ((error as { statusCode?: number } | null)?.statusCode === 504) throw error;
        Logger.warning('Extração local falhou; repetindo uma vez.', 'YtDlp');
        return this.resolveOnce(url, kind, 'default', signal);
      }
    });
  }

  private async resolveOnce(url: string, kind: 'video' | 'audio', client = 'default', signal?: AbortSignal): Promise<ResolvedMedia> {
    {
      const result = await runCommand(
        [YTDLP_BIN, ...baseArgs(url, client), '--dump-single-json', '--', url],
        { timeoutMs: Math.min(extractorTimeoutMs(), 12_000), maxOutputBytes: 2 * 1024 * 1024, signal }
      );

      if (result.timedOut) {
        throw new DangerError('A extração da mídia excedeu o tempo limite.', 504);
      }

      const data = parseDumpedJson(result.stdout);
      const entry = data?._type === 'playlist' && Array.isArray(data.entries) ? data.entries[0] : data;
      if (!entry || typeof entry !== 'object') {
        Logger.warning(
          `Extrator local não devolveu mídia: ${extractorFailureReason(result.stderr)}`,
          'YtDlp'
        );
        throw downloadFailure('Não foi possível obter a mídia deste link.', result.stderr);
      }

      const format = pickFormat(entry, kind);
      if (!format) {
        throw new WarningError(
          kind === 'video'
            ? 'Não foi encontrado vídeo neste link.'
            : 'Não foi encontrado áudio neste link.',
          502
        );
      }

      return {
        mediaType: kind,
        directUrl: format.url,
        // A extensão é a do formato real (m4a, opus, webm...): o nome do
        // arquivo em /storage/ precisa corresponder ao conteúdo entregue.
        suggestedExt: kind === 'video' ? 'mp4' : format.ext || 'mp3',
        metadata: toMetadata(entry),
        audioOnly: format.audioOnly,
        protocol: format.protocol,
        hasAudio: format.hasAudio,
        needsMux: format.needsMux
      };
    }
  }

  /**
   * Baixa o áudio de uma URL e converte para MP3 no caminho informado.
   * Devolve o caminho do arquivo gerado; lança erro se nada for criado.
   * Último recurso: prefira downloadAudioBest, que evita a reconversão
   * quando a origem já entrega AAC.
   */
  async downloadAudio(url: string, outputPath: string, options: AudioDownloadOptions = {}): Promise<string> {
    return runHeavyWork(1, async () => {
      const startedAt = Date.now();
      return this.raceFileAttempts(url, outputPath, options, (client, tryPath, signal) =>
        this.downloadAudioOnce(url, tryPath, client, { ...options, signal }, startedAt));
    });
  }

  /**
   * Baixa o áudio sem reconversão quando a origem já entrega AAC
   * (YouTube itag 140 / formato progressivo, SoundCloud HLS AAC): extrai
   * o fluxo de áudio para .m4a em vez de recodificar para MP3. Fragmentos
   * HLS são baixados em paralelo (-N 8), o que derruba o tempo do
   * SoundCloud de ~22s para ~8s medidos. Devolve o caminho e a extensão
   * real do arquivo gerado.
   */
  async downloadAudioFast(url: string, outputPath: string, options: AudioDownloadOptions = {}): Promise<string> {
    return runHeavyWork(1, async () => {
      const startedAt = Date.now();
      return this.raceFileAttempts(url, outputPath, options, (client, tryPath, signal) =>
        this.downloadAudioFastOnce(url, tryPath, client, { ...options, signal }, startedAt));
    });
  }

  private async downloadAudioFastOnce(
    url: string,
    outputPath: string,
    client: string,
    options: AudioDownloadOptions,
    startedAt: number
  ): Promise<string> {
    const result = await runCommand(
      [
        YTDLP_BIN, ...baseArgs(url, client),
        '-N', '8',
        '-f', AUDIO_SELECTOR,
        '-x', '--audio-format', 'm4a',
        // Falha rápida (mesmo padrão do play): insistir nos mesmos
        // fragmentos recusados só empilhava minutos sem resposta.
        '--retries', '1', '--fragment-retries', '1', '--extractor-retries', '0',
        ...(options.writeInfoJson ? ['--write-info-json'] : []),
        '-o', outputPath, '--max-filesize', '200M', '--', url
      ],
      { timeoutMs: this.attemptTimeoutMs(options, startedAt, options.deadlineMs ?? 25_000), maxOutputBytes: 512 * 1024, signal: options.signal }
    );

    if (result.timedOut) {
      throw new DangerError('O download do áudio excedeu o tempo limite.', 504);
    }

    const produced = outputPath.endsWith('.m4a') ? outputPath : `${outputPath}.m4a`;
    if (!existsSync(produced)) {
      Logger.warning(`Download rápido sem arquivo: ${extractorFailureReason(result.stderr)}`, 'YtDlp');
      throw downloadFailure('Não foi possível baixar o áudio deste link.', result.stderr);
    }
    return produced;
  }

  /**
   * Melhor esforço para obter o arquivo de áudio: primeiro sem
   * reconversão (.m4a, mais rápido e sem perda), depois o caminho MP3
   * com recodificação. `tmpBase` é o caminho sem extensão; devolve o
   * arquivo gerado e sua extensão real.
   */
  async downloadAudioBest(
    url: string,
    tmpBase: string,
    options: AudioDownloadOptions = {}
  ): Promise<{ path: string; extension: 'm4a' | 'mp3' }> {
    const startedAt = Date.now();
    const remaining = () => options.deadlineMs === undefined
      ? undefined
      : options.deadlineMs - (Date.now() - startedAt);
    try {
      const produced = await this.downloadAudioFast(url, `${tmpBase}.m4a`, options);
      return { path: produced, extension: 'm4a' };
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') throw error;
      // Falha de extração/download: o caminho MP3 usa o mesmo
      // seletor e os mesmos clientes, então repetiria as mesmas
      // extrações recusadas (medido: dezenas de segundos a mais
      // antes do erro ou do próximo candidato). Só a falha de
      // conversão/contêiner — ou causa desconhecida — tenta o MP3.
      const kind = failureKindOf(error);
      if (kind === 'definitive' || kind === 'extraction') throw error;
      Logger.warning('Download rápido de áudio falhou; usando MP3 com recodificação.', 'YtDlp');
    }
    const left = remaining();
    if (left !== undefined && left < 8_000) {
      throw new DangerError('O download do áudio excedeu o tempo limite.', 504);
    }
    const produced = await this.downloadAudio(url, `${tmpBase}.mp3`, {
      ...options,
      deadlineMs: left,
      writeInfoJson: false
    });
    return { path: produced, extension: 'mp3' };
  }

  /**
   * Teto de uma tentativa: o menor entre o teto próprio e o prazo
   * total restante. Com orçamento maior (trabalho), o teto próprio
   * escala junto — teto fixo de 22-28s desperdiçava o prazo maior e
   * a tentativa morria a segundos de entregar o arquivo.
   */
  private attemptTimeoutMs(options: AudioDownloadOptions, startedAt: number, capMs: number): number {
    if (options.deadlineMs === undefined) return capMs;
    const remaining = options.deadlineMs - (Date.now() - startedAt);
    const scaledCapMs = Math.max(capMs, Math.floor(options.deadlineMs * 0.85));
    return Math.max(1_000, Math.min(scaledCapMs, remaining));
  }

  private async downloadAudioOnce(
    url: string,
    outputPath: string,
    client: string,
    options: AudioDownloadOptions,
    startedAt: number
  ): Promise<string> {
    {
      const result = await runCommand(
        [
          YTDLP_BIN, ...baseArgs(url, client),
          '-N', '8',
          '-f', AUDIO_SELECTOR,
          '-x', '--audio-format', 'mp3', '--audio-quality', options.audioBitrateKbps ? `${options.audioBitrateKbps}K` : '0',
          // Codificador no modo rápido: mesmo bitrate, metade do tempo
          // de conversão medido numa faixa de ~4min30.
          '--postprocessor-args', 'ExtractAudio:-compression_level 9',
          '--retries', '1', '--fragment-retries', '1', '--extractor-retries', '0',
          '-o', outputPath, '--max-filesize', '200M', '--', url
        ],
        { timeoutMs: this.attemptTimeoutMs(options, startedAt, options.deadlineMs ?? 25_000), maxOutputBytes: 512 * 1024, signal: options.signal }
      );

      if (result.timedOut) {
        throw new DangerError('O download do áudio excedeu o tempo limite.', 504);
      }

      const produced = outputPath.endsWith('.mp3') ? outputPath : `${outputPath}.mp3`;
      if (!existsSync(produced)) {
        Logger.warning(`Download de áudio sem arquivo: ${extractorFailureReason(result.stderr)}`, 'YtDlp');
        throw downloadFailure('Não foi possível baixar o áudio deste link.', result.stderr);
      }
      return produced;
    }
  }

  /**
   * Baixa só o áudio e entrega MP3 (192k). Uma única extração: prefere a
   * faixa de áudio AAC, que converte rápido, e não roda resolução em
   * paralelo disputando o mesmo limite de extrações.
   */
  async downloadAudioMp3(url: string, tmpBase: string, options: AudioDownloadOptions = {}): Promise<string> {
    return runHeavyWork(1, async () => {
      const startedAt = Date.now();
      return this.raceFileAttempts(url, `${tmpBase}.mp3`, options, async (client, tryPath, signal) => {
        const result = await runCommand(
          [
            YTDLP_BIN, ...baseArgs(url, client),
            '-N', '8',
            '-f', AUDIO_SELECTOR,
            '-x', '--audio-format', 'mp3', '--audio-quality', `${options.audioBitrateKbps ?? 192}K`,
            '--postprocessor-args', 'ExtractAudio:-compression_level 9',
            '--retries', '1', '--fragment-retries', '1', '--extractor-retries', '0',
            '-o', tryPath, '--max-filesize', '200M', '--', url
          ],
          { timeoutMs: this.attemptTimeoutMs(options, startedAt, 22_000), maxOutputBytes: 512 * 1024, signal }
        );
        if (result.timedOut) {
          throw new DangerError('O download do áudio excedeu o tempo limite.', 504);
        }
        if (!existsSync(tryPath)) {
          Logger.warning(
            `Download MP3 sem arquivo (cliente ${client}): ${extractorFailureReason(result.stderr)}`,
            'YtDlp'
          );
          throw downloadFailure('Não foi possível baixar o áudio deste link.', result.stderr);
        }
        return tryPath;
      });
    });
  }

  /**
   * Baixa vídeo (até 720p) e áudio em paralelo e monta um MP4 com som.
   * A entrega por referência não serve para vídeo: o formato progressivo
   * com som é recusado pela origem (403) e os formatos maiores são só de
   * vídeo (mudo). 720p é o ponto de equilíbrio velocidade/qualidade:
   * medido num vídeo de 4min42, o fluxo 720p H.264 por HTTPS levou
   * ~49s (conexão única estrangulada pela origem), mas o mesmo 720p
   * pela lista de fragmentos (HLS, fragmentos em paralelo) levou
   * ~27s no total com o áudio — o mesmo tempo do antigo 480p por
   * HTTPS (~25s), com o dobro de pixels. Por isso o seletor prefere
   * o fluxo em fragmentos e só cai para HTTPS se ele não existir.
   * A origem recusa parte das extrações com 403 de forma
   * intermitente; cada fluxo retenta.
   */
  async downloadVideoWithAudio(url: string, tmpBase: string, options: AudioDownloadOptions = {}): Promise<string> {
    const videoPath = `${tmpBase}-video.mp4`;
    const audioPath = `${tmpBase}-audio.m4a`;
    const outputPath = `${tmpBase}.mp4`;
    const { unlinkSync } = await import('node:fs');
    try {
      await Promise.all([
        this.downloadFormat(url, videoSelector(options.maxHeight ?? 720), videoPath, options),
        this.downloadFormat(url, AUDIO_SELECTOR, audioPath, options)
      ]);
      const ffmpeg = Bun.which('ffmpeg');
      if (!ffmpeg) throw new DangerError('Não foi possível preparar este vídeo agora. Tente novamente mais tarde.', 502);
      const mux = await runCommand(
        [ffmpeg, '-y', '-nostdin', '-hide_banner', '-loglevel', 'error',
          '-i', videoPath, '-i', audioPath, '-c', 'copy', '-movflags', '+faststart', outputPath],
        { timeoutMs: 60_000, maxOutputBytes: 512 * 1024, signal: options.signal }
      );
      if (mux.timedOut || mux.code !== 0 || !existsSync(outputPath)) {
        throw new WarningError('Não foi possível preparar este vídeo agora. Tente novamente.', 502);
      }
      return outputPath;
    } finally {
      for (const path of [videoPath, audioPath]) {
        try { unlinkSync(path); } catch { /* já removido */ }
      }
    }
  }

  /** Baixa um formato específico, com retentativas para o 403 intermitente. */
  private async downloadFormat(url: string, selector: string, outputPath: string, options: AudioDownloadOptions = {}): Promise<void> {
    return runHeavyWork(1, async () => {
      let lastError: unknown = null;
      // Padrão, alternativo e padrão de novo (o 403 da origem é
      // intermitente). Teto por tentativa bem menor que os antigos
      // 300s: 3 tentativas daquele tamanho deixavam a requisição
      // sem resposta por mais de 3 minutos no serviço hospedado.
      const formatStartedAt = Date.now();
      const clients = isYouTubeUrl(url)
        ? [YOUTUBE_PLAYER_CLIENTS[0], YOUTUBE_PLAYER_CLIENTS[1]]
        : ['default', 'default'];
      for (let attempt = 0; attempt < clients.length; attempt += 1) {
        try {
          const result = await runCommand(
            [
              YTDLP_BIN, ...baseArgs(url, clients[attempt]),
              '-N', '8',
              '-f', selector,
              '--retries', '1', '--fragment-retries', '1', '--extractor-retries', '0',
              '-o', outputPath, '--max-filesize', '200M', '--', url
            ],
            { timeoutMs: this.attemptTimeoutMs(options, formatStartedAt, 28_000), maxOutputBytes: 512 * 1024, signal: options.signal }
          );
          if (result.timedOut) {
            throw new DangerError('O download do vídeo excedeu o tempo limite.', 504);
          }
          if (!existsSync(outputPath)) {
            Logger.warning(
              `Download de fluxo sem arquivo (cliente ${clients[attempt]}): ${extractorFailureReason(result.stderr)}`,
              'YtDlp'
            );
            throw downloadFailure('Não foi possível baixar o vídeo deste link.', result.stderr);
          }
          return;
        } catch (error) {
          if (error instanceof Error && error.name === 'AbortError') throw error;
          lastError = error;
          Logger.warning(
            `Download de fluxo de vídeo falhou (tentativa ${attempt + 1}/${clients.length}, cliente ${clients[attempt]}).`,
            'YtDlp'
          );
          if (failureKindOf(error) === 'definitive') break;
          if (attempt < clients.length - 1) await new Promise(resolve => setTimeout(resolve, 800));
        }
      }
      throw lastError;
    });
  }

  /** Busca no YouTube e devolve o primeiro resultado com duração. */
  async searchYouTube(query: string): Promise<YouTubeSearchResult> {
    const cleaned = query.trim().slice(0, 200);
    if (!cleaned) throw new WarningError('Termo de busca vazio.', 400);

    const result = await runCommand(
      [
        YTDLP_BIN, '--ignore-config', '--no-cache-dir', '--no-playlist', '--no-warnings', '--socket-timeout', '10',
        ...(NO_CHECK_CERTIFICATES ? ['--no-check-certificates'] : []),
        '--extractor-args', 'youtube:player_client=default',
        '--get-id', '--get-title', '--get-duration', `ytsearch1:${cleaned}`
      ],
      { timeoutMs: extractorTimeoutMs(), maxOutputBytes: 256 * 1024 }
    );

    if (result.timedOut) {
      throw new DangerError('A busca no YouTube excedeu o tempo limite.', 504);
    }

    const lines = result.stdout.split('\n').map(line => line.trim()).filter(Boolean);
    const [title, videoId, durationRaw] = lines;
    const duration = Number(durationRaw);
    if (!title || !videoId || !Number.isFinite(duration)) {
      throw new WarningError('Não foi encontrado áudio correspondente.', 502);
    }
    return { videoId, title, duration };
  }

  /**
   * Baixa o vídeo já montado com o áudio quando a origem só entrega
   * fluxos separados (vídeo mudo + áudio à parte). Prefere o codec
   * mais compatível e limita o lado menor a 720: é o ponto de
   * equilíbrio velocidade/qualidade (o progressivo combinado, quando
   * existe, já dispensa esta montagem e sai por referência na hora).
   * Devolve o caminho do MP4 gerado.
   */
  /**
   * Baixa uma lista de reprodução (HLS) e monta o MP4 com som. O
   * conversor buscando a lista direto não honra o proxy de egresso do
   * ambiente e a conexão trava; o extrator local busca os fragmentos
   * pelo mesmo caminho das outras mídias.
   */
  async downloadHlsMp4(url: string, outputPath: string): Promise<string> {
    return runHeavyWork(1, async () => {
      const result = await runCommand(
        [
          YTDLP_BIN, ...baseArgs(url),
          '-N', '8',
          '--merge-output-format', 'mp4',
          '--retries', '1', '--fragment-retries', '1', '--extractor-retries', '0',
          '-o', outputPath, '--max-filesize', '200M', '--', url
        ],
        { timeoutMs: 45_000, maxOutputBytes: 512 * 1024 }
      );
      if (result.timedOut) {
        throw new DangerError('O download do vídeo excedeu o tempo limite.', 504);
      }
      if (!existsSync(outputPath)) {
        Logger.warning(
          `Lista de reprodução sem arquivo: ${extractorFailureReason(result.stderr)}`,
          'YtDlp'
        );
        throw new WarningError('Não foi possível baixar o vídeo deste link.', 502);
      }
      return outputPath;
    });
  }

  async downloadVideoMuxed(url: string, outputPath: string): Promise<string> {
    return runHeavyWork(1, async () => {
      const result = await runCommand(
        [
          YTDLP_BIN, ...baseArgs(url),
          '-N', '8',
          '-f', 'bv*+ba/b',
          '-S', 'res:720,vcodec:h264,acodec:aac',
          '--merge-output-format', 'mp4',
          '--retries', '1', '--fragment-retries', '1', '--extractor-retries', '0',
          '-o', outputPath, '--max-filesize', '200M', '--', url
        ],
        { timeoutMs: 45_000, maxOutputBytes: 512 * 1024 }
      );

      if (result.timedOut) {
        throw new DangerError('O download do vídeo excedeu o tempo limite.', 504);
      }

      const produced = outputPath.endsWith('.mp4') ? outputPath : `${outputPath}.mp4`;
      if (!existsSync(produced)) {
        Logger.warning('Extrator local não gerou o vídeo montado.', 'YtDlp');
        throw new WarningError('Não foi possível baixar o vídeo deste link.', 502);
      }
      return produced;
    });
  }

  /**
   * Códigos dos itens de um carrossel, na ordem da publicação. O
   * extrator lista o álbum como coleção e tenta cada item; itens de
   * foto não têm formato de vídeo e são identificados no registro da
   * tentativa. Devolve [] quando não é carrossel.
   */
  async carouselChildCodes(url: string, ownCode?: string): Promise<string[]> {
    return runHeavyWork(1, async () => {
      const args = baseArgs(url).filter(arg => arg !== '--no-playlist');
      const result = await runCommand(
        [YTDLP_BIN, ...args, '--dump-single-json', '--', url],
        { timeoutMs: extractorTimeoutMs(), maxOutputBytes: 2 * 1024 * 1024 }
      ).catch(() => null);
      if (!result) return [];
      if (result.timedOut) return [];
      const data = parseDumpedJson(result.stdout);
      if (!data || data._type !== 'playlist' || !Array.isArray(data.entries) || data.entries.length < 2) {
        return [];
      }
      const codes: string[] = [];
      for (const match of result.stderr.matchAll(/\[Instagram\] ([A-Za-z0-9_-]{5,30}):/g)) {
        const code = match[1];
        if (code !== ownCode && !codes.includes(code)) codes.push(code);
      }
      return codes.slice(0, 20);
    });
  }

  /**
   * Lista as URLs diretas de mídia de uma página (galerias/fotos).
   * Último recurso para foto do Instagram e imagem do Pinterest.
   */
  async galleryDlUrls(url: string, timeoutMs: number = 20_000): Promise<string[]> {
    // Mesmo teto de concorrência das outras extrações: sem ele, cada
    // requisição abria um processo novo sem limite.
    return runHeavyWork(1, async () => {
    const result = await runCommand(
      [GALLERYDL_BIN, '--ignore-config', '--get-urls', '--', url],
      { timeoutMs, maxOutputBytes: 512 * 1024 }
    ).catch(() => null);
    if (!result) return [];

     if (result.timedOut || result.code !== 0) return [];

    // As linhas podem vir prefixadas ("ytdl:<url>" para mídia que o
    // extrator de vídeo resolveria, "| <url>" para formatos
    // alternativos): extrai a URL de cada linha.
    return result.stdout
      .split('\n')
      .map(line => line.match(/https:\/\/[^\s]+/i)?.[0])
      .filter((line): line is string => Boolean(line));
    });
  }
}

export const ytDlpService = new YtDlpService();
