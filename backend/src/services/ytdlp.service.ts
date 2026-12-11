import { existsSync } from 'node:fs';
import { DangerError, WarningError } from '@errors/index';
import { Logger } from '@utils/logger';
import { Semaphore } from '@utils/semaphore.util';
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
const MAX_CONCURRENT_EXTRACTIONS = 3;

function isYouTubeUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return /(?:^|\.)youtube\.com$/.test(host) || /(?:^|\.)youtu\.be$/.test(host) || /(?:^|\.)music\.youtube\.com$/.test(host);
  } catch {
    return false;
  }
}

function baseArgs(url: string): string[] {
  const args: string[] = ['--no-playlist', '--no-warnings', '--socket-timeout', '25'];
  if (NO_CHECK_CERTIFICATES) args.push('--no-check-certificates');
  // O cliente web do YouTube exige confirmação de robô a partir de IPs de
  // nuvem; o cliente Android resolve sem login.
  if (isYouTubeUrl(url)) args.push('--extractor-args', 'youtube:player_client=android');
  return args;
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

function pickFormat(data: any, kind: 'video' | 'audio'): { url: string; ext?: string } | undefined {
  const formats = Array.isArray(data?.formats) ? data.formats : [];
  const withUrl = formats.filter((format: any) => typeof format?.url === 'string' && /^https:\/\//i.test(format.url));

  if (kind === 'video') {
    const videos = withUrl.filter((format: any) => format.vcodec && format.vcodec !== 'none');
    const mp4 = videos.filter((format: any) => format.ext === 'mp4' && (!format.height || format.height <= 1080));
    const sorted = [...(mp4.length > 0 ? mp4 : videos)].sort((a: any, b: any) => (b.height || 0) - (a.height || 0));
    const best = sorted[0] ?? withUrl[0];
    return best ? { url: best.url, ext: best.ext } : undefined;
  }

  const audios = withUrl.filter((format: any) => format.acodec && format.acodec !== 'none');
  const sorted = [...(audios.length > 0 ? audios : withUrl)].sort((a: any, b: any) => (b.abr || 0) - (a.abr || 0));
  const best = sorted[0];
  return best ? { url: best.url, ext: best.ext } : undefined;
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
class YtDlpService {
  private readonly semaphore = new Semaphore(MAX_CONCURRENT_EXTRACTIONS);

  async resolve(url: string, kind: 'video' | 'audio'): Promise<ResolvedMedia> {
    return this.semaphore.run(async () => {
      // A resposta do YouTube varia por requisição a partir de IPs de
      // nuvem (às vezes sem formatos reproduzíveis): retenta a extração
      // poucas vezes antes de desistir.
      let lastError: unknown = null;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          return await this.resolveOnce(url, kind);
        } catch (error) {
          lastError = error;
          Logger.warning(`Extração local falhou (tentativa ${attempt + 1}/3).`, 'YtDlp');
          if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 800));
        }
      }
      throw lastError;
    });
  }

  private async resolveOnce(url: string, kind: 'video' | 'audio'): Promise<ResolvedMedia> {
    {
      const result = await runCommand(
        [YTDLP_BIN, ...baseArgs(url), '--dump-single-json', url],
        { timeoutMs: extractorTimeoutMs(), maxOutputBytes: 2 * 1024 * 1024 }
      );

      if (result.timedOut) {
        throw new DangerError('A extração da mídia excedeu o tempo limite.', 504);
      }

      const data = parseDumpedJson(result.stdout);
      const entry = data?._type === 'playlist' && Array.isArray(data.entries) ? data.entries[0] : data;
      if (!entry || typeof entry !== 'object') {
        Logger.warning('Extrator local não devolveu mídia.', 'YtDlp');
        throw new WarningError('Não foi possível obter a mídia deste link.', 502);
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
        suggestedExt: kind === 'video' ? 'mp4' : 'mp3',
        metadata: toMetadata(entry)
      };
    }
  }

  /**
   * Baixa o áudio de uma URL e converte para MP3 no caminho informado.
   * Devolve o caminho do arquivo gerado; lança erro se nada for criado.
   */
  async downloadAudio(url: string, outputPath: string): Promise<string> {
    return this.semaphore.run(async () => {
      // Mesma variação por requisição do YouTube: retenta o download
      // poucas vezes antes de desistir.
      let lastError: unknown = null;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          return await this.downloadAudioOnce(url, outputPath);
        } catch (error) {
          lastError = error;
          Logger.warning(`Download de áudio falhou (tentativa ${attempt + 1}/2).`, 'YtDlp');
          if (attempt === 0) await new Promise(resolve => setTimeout(resolve, 800));
        }
      }
      throw lastError;
    });
  }

  private async downloadAudioOnce(url: string, outputPath: string): Promise<string> {
    {
      const result = await runCommand(
        [
          YTDLP_BIN, ...baseArgs(url),
          '-x', '--audio-format', 'mp3', '--audio-quality', '0',
          '--retries', '3',
          '-o', outputPath, url
        ],
        { timeoutMs: 180_000, maxOutputBytes: 512 * 1024 }
      );

      if (result.timedOut) {
        throw new DangerError('O download do áudio excedeu o tempo limite.', 504);
      }

      const produced = outputPath.endsWith('.mp3') ? outputPath : `${outputPath}.mp3`;
      if (!existsSync(produced)) {
        Logger.warning('Extrator local não gerou o arquivo de áudio.', 'YtDlp');
        throw new WarningError('Não foi possível baixar o áudio deste link.', 502);
      }
      return produced;
    }
  }

  /** Busca no YouTube e devolve o primeiro resultado com duração. */
  async searchYouTube(query: string): Promise<YouTubeSearchResult> {
    const cleaned = query.trim().slice(0, 200);
    if (!cleaned) throw new WarningError('Termo de busca vazio.', 400);

    const result = await runCommand(
      [
        YTDLP_BIN, '--no-playlist', '--no-warnings', '--socket-timeout', '25',
        ...(NO_CHECK_CERTIFICATES ? ['--no-check-certificates'] : []),
        '--extractor-args', 'youtube:player_client=android',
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
   * Lista as URLs diretas de mídia de uma página (galerias/fotos).
   * Último recurso para foto do Instagram e imagem do Pinterest.
   */
  async galleryDlUrls(url: string, timeoutMs: number = 20_000): Promise<string[]> {
    const result = await runCommand(
      [GALLERYDL_BIN, '--get-urls', url],
      { timeoutMs, maxOutputBytes: 512 * 1024 }
    );

    if (result.timedOut || result.code !== 0) return [];

    return result.stdout
      .split('\n')
      .map(line => line.trim())
      .filter(line => /^https:\/\//i.test(line));
  }
}

export const ytDlpService = new YtDlpService();
