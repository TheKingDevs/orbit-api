import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DangerError, WarningError } from '@errors/index';
import { Logger } from '@utils/logger';
import { readTextWithLimit } from '@utils/responseLimit.util';
import { runCommand, resolveBin } from '@utils/subprocess.util';
import { Semaphore } from '@utils/semaphore.util';
import { getTempDir } from '@utils/temp.util';
import { spotdlTimeoutMs } from '@utils/timeout.util';
import { validateSafeUrl } from '@utils/urlSecurity.util';
import { TtlCache } from '@utils/ttlCache.util';
import { storageService, type StoredMedia } from '@services/storage.service';
import { ytDlpService, type YouTubeSearchResult } from '@services/ytdlp.service';
import { youtubeService } from '@services/youtube.service';
import type { MediaMetadata } from '@interface/IDownload';

export interface SpotifyDownload {
  stored: StoredMedia;
  metadata: MediaMetadata;
}

const SPOTDL_BIN = resolveBin('SPOTDL_BIN', '/opt/orbit-python/bin/spotdl', 'spotdl');
const NO_CHECK_CERTIFICATES = process.env.YTDLP_NO_CHECK_CERTIFICATES === 'true';
const MAX_EMBED_BYTES = 512 * 1024;
const DURATION_TOLERANCE_SECONDS = 3;

/**
 * Cache de faixas resolvidas (10 min, 200 entradas): repetir o mesmo
 * link devolve o mesmo arquivo sem tocar na origem de novo. O arquivo
 * em /storage/ vive 30 min, então a entrada do cache sempre aponta
 * para um arquivo ainda válido. Só sucessos são guardados.
 */
const spotifyDownloadCache = new TtlCache<SpotifyDownload>(10 * 60 * 1000, 200);

/** Invalida o cache de faixas do Spotify (ex.: testes ou mudança de comportamento). */
export function clearSpotifyDownloadCache(): void {
  spotifyDownloadCache.clear();
}

/** Extrai o id da faixa (22 caracteres) de uma URL de track. */
export function extractSpotifyTrackId(rawUrl: string): string | undefined {
  const match = rawUrl.match(/open\.spotify\.com\/track\/([A-Za-z0-9]{22})(?:[?#/]|$)/i)
    || rawUrl.match(/^spotify:track:([A-Za-z0-9]{22})$/i);
  return match?.[1];
}

function parseEmbedMetadata(html: string): { title?: string; artist?: string; duration?: number } {
  const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
  let title: string | undefined;
  let artist: string | undefined;
  if (titleMatch?.[1]) {
    const cleaned = titleMatch[1].replace(/\| Spotify\s*$/i, '').trim();
    const separator = cleaned.lastIndexOf(' - ');
    if (separator > 0) {
      title = cleaned.slice(0, separator).trim();
      artist = cleaned.slice(separator + 3).trim();
    } else {
      title = cleaned;
    }
  }
  const durationMatch = html.match(/"duration"\s*:\s*(\d+)/);
  const durationMs = durationMatch ? Number(durationMatch[1]) : NaN;
  return {
    title: title?.slice(0, 200),
    artist: artist?.slice(0, 200),
    duration: Number.isFinite(durationMs) && durationMs > 0 ? Math.round(durationMs / 1000) : undefined
  };
}

/**
 * Download de áudio de faixa do Spotify, sem chave e sem conta.
 * O áudio vem da faixa correspondente no YouTube (mesmo princípio de
 * ferramentas de backup de biblioteca): os metadados são os do Spotify
 * e a correspondência é validada pela duração.
 */
class SpotifyService {
  private readonly semaphore = new Semaphore(1);

  async downloadTrack(rawUrl: string): Promise<SpotifyDownload> {
    const url = validateSafeUrl(rawUrl, { platform: 'spotify', fieldName: 'url' });
    const trackId = extractSpotifyTrackId(url);
    if (!trackId) {
      throw new WarningError('Informe o link de uma faixa do Spotify (open.spotify.com/track/...).', 400);
    }

    const cached = spotifyDownloadCache.get(trackId);
    if (cached) return cached;

    // Caminho rápido: metadados da faixa, busca da correspondente no
    // YouTube e entrega por referência quando o formato é só áudio por
    // URL progressiva; senão baixa e extrai o áudio sem reconversão.
    // ~3-6s medidos, contra ~62-94s do download completo anterior.
    try {
      const fast = await this.downloadWithReference(trackId);
      spotifyDownloadCache.set(trackId, fast);
      return fast;
    } catch (error) {
      Logger.warning('Caminho rápido do Spotify falhou; usando o download completo.', 'Spotify');
    }

    const result = await this.semaphore.run(async () => {
      const tmpDir = getTempDir();
      const outputTemplate = join(tmpDir, `spotify-${trackId}.{output-ext}`);

      try {
        const produced = await this.downloadWithSpotdl(url, outputTemplate);
        const metadata = await this.fetchTrackMetadata(trackId);
        const stored = await storageService.registerLocalFile(produced, 'audio', 'mp3');
        return {
          stored,
          metadata: {
            title: metadata.title || 'Spotify Audio',
            duration: metadata.duration || 0,
            author: metadata.artist || 'Spotify',
            thumbnail: metadata.thumbnail
          }
        };
      } catch (spotdlError) {
        Logger.warning('Download principal do Spotify falhou; tentando o caminho alternativo.', 'Spotify');
      }

      return this.downloadWithFallback(trackId);
    });
    spotifyDownloadCache.set(trackId, result);
    return result;
  }

  /**
   * Caminho rápido do Spotify: metadados (página de incorporação +
   * oEmbed em paralelo) → busca da faixa correspondente no YouTube →
   * entrega por referência quando possível, senão extração do áudio
   * sem reconversão. A correspondência continua validada pela duração.
   */
  private async downloadWithReference(trackId: string): Promise<SpotifyDownload> {
    const metadata = await this.fetchTrackMetadata(trackId);
    if (!metadata.title || !metadata.artist) {
      throw new WarningError('Não foi possível obter os dados desta faixa do Spotify.', 502);
    }

    const query = `${metadata.artist} - ${metadata.title}`;
    const match = await this.searchYouTubeMatch(query);

    if (metadata.duration && Math.abs(match.duration - metadata.duration) > DURATION_TOLERANCE_SECONDS) {
      Logger.warning('Correspondência de áudio do Spotify divergiu na duração.', 'Spotify');
      throw new WarningError('Não foi encontrado áudio correspondente a esta faixa.', 502);
    }

    const videoUrl = `https://www.youtube.com/watch?v=${match.videoId}`;
    const meta: MediaMetadata = {
      title: metadata.title,
      duration: metadata.duration || match.duration,
      author: metadata.artist,
      thumbnail: metadata.thumbnail
    };
    // Resolução e download rodam em paralelo (mesmo modelo do áudio do
    // YouTube): a referência vence quando há formato só de áudio; senão
    // o arquivo já está a caminho. Se a referência vencer, o temporário
    // do download é descartado sem bloquear a resposta.
    const tmpBase = join(getTempDir(), `spotify-${trackId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    const downloadPromise = ytDlpService.downloadAudioBest(videoUrl, tmpBase)
      .then(produced => ({ ok: true as const, produced }))
      .catch(() => ({ ok: false as const }));
    let resolved;
    try {
      resolved = await ytDlpService.resolve(videoUrl, 'audio');
    } catch {
      Logger.warning('Resolução local do áudio do Spotify falhou; aguardando o download do arquivo.', 'Spotify');
    }
    if (resolved?.audioOnly && (resolved.protocol === 'https' || resolved.protocol === 'http')) {
      void downloadPromise.then(result => {
        if (result.ok) storageService.remove(result.produced.path);
      });
      const stored = await storageService.registerRemote(resolved.directUrl, 'audio', resolved.suggestedExt || 'm4a');
      return { stored, metadata: meta };
    }
    const downloaded = await downloadPromise;
    if (!downloaded.ok) {
      throw new WarningError('Não foi possível obter o áudio desta faixa.', 502);
    }
    const stored = await storageService.registerLocalFile(downloaded.produced.path, 'audio', downloaded.produced.extension);
    return { stored, metadata: meta };
  }

  private async downloadWithSpotdl(url: string, outputTemplate: string): Promise<string> {
    const ytDlpArgs = [
      '--extractor-args', 'youtube:player_client=android',
      ...(NO_CHECK_CERTIFICATES ? ['--no-check-certificates'] : [])
    ].join(' ');

    const result = await runCommand(
      [
        SPOTDL_BIN, 'download', url,
        '--output', outputTemplate,
        '--format', 'mp3',
        '--bitrate', '192k',
        '--yt-dlp-args', ytDlpArgs
      ],
      { timeoutMs: spotdlTimeoutMs(), maxOutputBytes: 512 * 1024 }
    );

    if (result.timedOut) {
      throw new DangerError('O download do Spotify excedeu o tempo limite.', 504);
    }

    const produced = outputTemplate.replace('{output-ext}', 'mp3');
    if (result.code !== 0 || !existsSync(produced)) {
      throw new WarningError('Não foi possível baixar esta faixa do Spotify.', 502);
    }
    return produced;
  }

  private async downloadWithFallback(trackId: string): Promise<SpotifyDownload> {
    const metadata = await this.fetchTrackMetadata(trackId);
    if (!metadata.title || !metadata.artist) {
      throw new WarningError('Não foi possível obter os dados desta faixa do Spotify.', 502);
    }

    const query = `${metadata.artist} - ${metadata.title}`;
    const match = await this.searchYouTubeMatch(query);

    if (metadata.duration && Math.abs(match.duration - metadata.duration) > DURATION_TOLERANCE_SECONDS) {
      Logger.warning('Correspondência de áudio do Spotify divergiu na duração.', 'Spotify');
      throw new WarningError('Não foi encontrado áudio correspondente a esta faixa.', 502);
    }

    const tmpBase = join(getTempDir(), `spotify-${trackId}`);
    const produced = await ytDlpService.downloadAudioBest(
      `https://www.youtube.com/watch?v=${match.videoId}`,
      tmpBase
    );
    const stored = await storageService.registerLocalFile(produced.path, 'audio', produced.extension);
    return {
      stored,
      metadata: {
        title: metadata.title,
        duration: metadata.duration || match.duration,
        author: metadata.artist,
        thumbnail: metadata.thumbnail
      }
    };
  }

  /**
   * Busca a faixa correspondente no YouTube: primeiro pela busca do
   * extrator (bloqueada por confirmação de robô a partir de IPs de
   * nuvem) e, se falhar, pela busca direta na página de resultados,
   * que não depende do extrator.
   */
  private async searchYouTubeMatch(query: string): Promise<YouTubeSearchResult> {
    try {
      return await ytDlpService.searchYouTube(query);
    } catch {
      Logger.warning('Busca do extrator falhou; usando busca direta do YouTube.', 'Spotify');
    }
    const direct = await youtubeService.search(query);
    const first = (direct.data ?? [])[0];
    if (!first?.id) {
      throw new WarningError('Não foi encontrado áudio correspondente.', 502);
    }
    return {
      videoId: first.id,
      title: first.titulo || first.title || '',
      duration: Number(first.segundos) || 0
    };
  }

  /** Metadados da faixa pela página de incorporação pública + oEmbed (em paralelo). */
  async fetchTrackMetadata(trackId: string): Promise<{
    title?: string;
    artist?: string;
    duration?: number;
    thumbnail?: string;
  }> {
    const [embed, oembed] = await Promise.all([
      this.fetchEmbedMetadata(trackId),
      this.fetchOembedMetadata(trackId)
    ]);
    return {
      title: embed.title || oembed.title,
      artist: embed.artist,
      duration: embed.duration,
      thumbnail: oembed.thumbnail
    };
  }

  private async fetchEmbedMetadata(trackId: string): Promise<{
    title?: string;
    artist?: string;
    duration?: number;
  }> {
    try {
      const response = await fetch(`https://open.spotify.com/embed/track/${trackId}`, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
        },
        redirect: 'manual',
        signal: AbortSignal.timeout(10_000)
      });
      if (response.ok) {
        return parseEmbedMetadata(await readTextWithLimit(response, MAX_EMBED_BYTES));
      }
    } catch {
      Logger.warning('Página de incorporação do Spotify falhou.', 'Spotify');
    }
    return {};
  }

  private async fetchOembedMetadata(trackId: string): Promise<{
    title?: string;
    thumbnail?: string;
  }> {
    try {
      const response = await fetch(
        `https://open.spotify.com/oembed?url=${encodeURIComponent(`https://open.spotify.com/track/${trackId}`)}`,
        { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(10_000) }
      );
      if (response.ok) {
        const data = await response.json() as Record<string, unknown>;
        return {
          title: typeof data.title === 'string' ? data.title : undefined,
          thumbnail: typeof data.thumbnail_url === 'string' ? data.thumbnail_url : undefined
        };
      }
    } catch {
      Logger.warning('oEmbed do Spotify falhou.', 'Spotify');
    }
    return {};
  }
}

export const spotifyService = new SpotifyService();
