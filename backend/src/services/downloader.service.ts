import { IDownloaderService, MediaMetadata, ResolvedMedia } from '@interface/IDownload';
import { DownloadContext, DownloadRequestDTO, DownloadResponseDTO } from '@apptypes/download.type';
import { AppError, WarningError, DangerError } from '@errors/index';
import { Logger } from '@utils/logger';
import { MediaType, StoredMedia, storageService } from '@services/storage.service';
import { fetchSafeUrl, validateSafeUrl, TrustedPlatform } from '@utils/urlSecurity.util';
import { devWorldBRService } from '@services/devworldbr.service';
import { cobaltService } from '@services/cobalt.service';
import { ytDlpService } from '@services/ytdlp.service';
import { invidiousService } from '@services/invidious.service';
import { youtubeService } from '@services/youtube.service';
import { instagramPhotoService } from '@services/instagramPhoto.service';
import { slowMediaFetchTimeoutMs } from '@utils/timeout.util';
import { readTextWithLimit } from '@utils/responseLimit.util';
import { getTempDir } from '@utils/temp.util';
import { TtlCache, hashParams } from '@utils/ttlCache.util';
import { join } from 'node:path';
import { createWriteStream, unlinkSync } from 'node:fs';

const MAX_PINTEREST_PAGE_BYTES = 10 * 1024 * 1024;

/**
 * Cache de downloads resolvidos (10 min, 200 entradas): repetir a mesma
 * URL ou o mesmo nome devolve o mesmo arquivo já resolvido, sem tocar
 * na origem de novo. O arquivo em /storage/ vive 30 min, então a
 * entrada do cache sempre aponta para um arquivo ainda válido. Só
 * sucessos são guardados; falhas nunca entram no cache.
 */
const resolvedDownloadCache = new TtlCache<{
  filename: string;
  mediaType: MediaType;
  thumbnail?: string;
  metadata: MediaMetadata;
  imageFilenames?: string[];
}>(10 * 60 * 1000, 200);

function downloadCacheKey(dto: DownloadRequestDTO): string {
  const url = dto.url?.trim();
  if (url) return hashParams(['url', dto.platform, dto.type, url]);
  const name = dto.name?.trim().toLowerCase().replace(/\s+/g, ' ') ?? '';
  return hashParams(['name', dto.platform, dto.type, name]);
}

/** Invalida o cache de downloads (ex.: testes ou mudança de comportamento). */
export function clearResolvedDownloadCache(): void {
  resolvedDownloadCache.clear();
}

class BaseDownloaderService implements IDownloaderService {
  async processDownload(dto: DownloadRequestDTO, context?: DownloadContext): Promise<DownloadResponseDTO> {
    const baseUrl = (context?.baseUrl || process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');
    const cacheKey = downloadCacheKey(dto);
    const cached = resolvedDownloadCache.get(cacheKey);
    if (cached) {
      return {
        success: true,
        message: this.successMessage(cached.mediaType),
        mediaType: cached.mediaType,
        downloadUrl: `${baseUrl}/storage/${cached.filename}`,
        ...(cached.imageFilenames
          ? {
              images: cached.imageFilenames.map(name => `${baseUrl}/storage/${name}`),
              total: cached.imageFilenames.length
            }
          : {}),
        thumbnail: cached.thumbnail,
        metadata: cached.metadata
      };
    }

    const result = await this.processDownloadInner(dto, context);
    const filename = result.downloadUrl?.split('/storage/')[1];
    if (result.success && filename && result.mediaType && result.metadata) {
      const imageFilenames = result.images
        ?.map(image => image.split('/storage/')[1])
        .filter((name): name is string => Boolean(name));
      resolvedDownloadCache.set(cacheKey, {
        filename,
        mediaType: result.mediaType,
        thumbnail: result.thumbnail,
        metadata: result.metadata,
        imageFilenames: imageFilenames?.length ? imageFilenames : undefined
      });
    }
    return result;
  }

  private async processDownloadInner(dto: DownloadRequestDTO, context?: DownloadContext): Promise<DownloadResponseDTO> {
    try {
      const baseUrl = (context?.baseUrl || process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');
      const { url, name, platform, type } = dto;

      if (url) validateSafeUrl(url, { platform: platform as TrustedPlatform, fieldName: 'url' });

      let stored: StoredMedia;
      let metadata: MediaMetadata;

      if (type === 'video' || type === 'audio') {
        if (platform === 'youtube' && name?.trim()) {
          // Busca de vídeo interna primeiro (a mesma do recurso de busca,
          // ~1s medido): sem disputar o limite de chamadas do provedor
          // externo. Ele só entra se a busca interna não achar nada.
          const term = name.trim().slice(0, 500);
          let search: any;
          try {
            search = await youtubeService.search(term);
            if (!search?.data?.length) throw new Error('busca interna sem resultados');
          } catch {
            search = await devWorldBRService.ytSearch(term);
          }
          const entries = Array.isArray(search.data) ? search.data : Array.isArray(search.results) ? search.results : [];
          const item = entries.find((entry: any) => entry?.tipo !== 'live' && (entry?.link || entry?.url));
          const videoUrl = item?.link || item?.url;
          if (!videoUrl) throw new WarningError('Não foi possível encontrar o vídeo para o nome informado.', 404);

          const mediaType: MediaType = type === 'audio' ? 'audio' : 'video';
          const title = item?.titulo || item?.title || name.trim();
          const thumbnail = item?.imagen || item?.thumbnail;
          const author = item?.autor?.nome || item?.canal || item?.author || 'YouTube';
          const duration = this.parseDuration(item?.duracao) || Number(item?.segundos) || 0;

          return this.downloadYouTube(videoUrl, mediaType, baseUrl, { title, duration, author, thumbnail }, mediaType === 'audio');
        }

        if (platform === 'youtube' && url) {
          const mediaType: MediaType = type === 'audio' ? 'audio' : 'video';
          return this.downloadYouTube(url, mediaType, baseUrl, {});
        }

        if (platform === 'tiktok') {
          const tikwmMedia = await this.resolveTikTokMedia(url || '', type);
          if (!tikwmMedia) throw new WarningError('Não foi possível baixar este vídeo do TikTok agora. Tente novamente mais tarde ou use outro link público.', 502);
          stored = await storageService.registerRemote(
            tikwmMedia.directUrl,
            tikwmMedia.mediaType,
            tikwmMedia.suggestedExt,
            'tikwm'
          );
          metadata = tikwmMedia.metadata;

          return {
            success: true,
            message: this.successMessage(stored.mediaType),
            mediaType: stored.mediaType,
            downloadUrl: `${baseUrl}/storage/${stored.filename}`,
            thumbnail: metadata.thumbnail,
            metadata: {
              title: metadata.title || 'TikTok Media',
              duration: metadata.duration || 0,
              author: metadata.author || 'TikTok',
              thumbnail: metadata.thumbnail
            }
          };
        }

        if (platform === 'instagram') {
          const resolved = await this.resolveInstagramVideo(url || '');
          return this.deliverVideo(resolved, url || '', baseUrl);
        }

        if (platform === 'facebook') {
          const resolved = await this.resolveFacebookVideo(url || '');
          return this.deliverVideo(resolved, url || '', baseUrl);
        }

        if (platform === 'soundcloud') {
          return this.downloadSoundCloudAudio(url || '', baseUrl);
        }

        const pinterestMedia = platform === 'pinterest'
          ? await this.resolvePinterestWithFallback(url || '', type)
          : undefined;
        if (platform === 'pinterest' && !pinterestMedia) {
          throw new WarningError('Não foi possível obter a mídia do Pinterest agora. Tente novamente ou use outro link público.', 502);
        }
        const resolved = pinterestMedia ?? await this.resolveWithDevWorld(url || '', type, platform);
        const storedMedia = platform === 'youtube'
          ? await storageService.registerRemote(resolved.directUrl, resolved.mediaType, resolved.suggestedExt || (resolved.mediaType === 'audio' ? 'mp3' : 'mp4'))
          : await storageService.registerRemote(resolved.directUrl, resolved.mediaType, resolved.suggestedExt);
        return {
          success: true,
          message: this.successMessage(resolved.mediaType),
          mediaType: resolved.mediaType,
          downloadUrl: `${baseUrl}/storage/${storedMedia.filename}`,
          thumbnail: resolved.metadata.thumbnail,
          metadata: {
            title: resolved.metadata.title || `${platform} Media`,
            duration: resolved.metadata.duration || 0,
            author: resolved.metadata.author || platform,
            thumbnail: resolved.metadata.thumbnail
          }
        };
      } else {
        // Álbum/carrossel do Instagram: devolve todas as imagens.
        // type=image também detecta o álbum e inclui a lista, com
        // downloadUrl apontando para a primeira (compatibilidade).
        if (platform === 'instagram' && (type === 'image' || type === 'album')) {
          return this.downloadInstagramAlbum(url || '', baseUrl);
        }
        let resolved: ResolvedMedia | undefined | null;
        if (platform === 'facebook' && type === 'image') {
          resolved = await this.resolveFacebookImage(url || '');
        } else if (platform === 'pinterest') {
          resolved = await this.resolvePinterestWithFallback(url || '', type);
        } else {
          resolved = await this.resolveWithDevWorld(url || '', type, platform);
        }
        if (!resolved) {
          throw new WarningError('Não foi possível obter a mídia agora. Tente novamente ou use outro link público.', 502);
        }

        // Imagens e GIFs usam o mesmo modelo de entrega por referência
        // dos vídeos e áudios: o arquivo é buscado na origem a cada
        // acesso a /storage/, em vez de persistido na requisição.
        stored = await storageService.registerRemote(resolved.directUrl, resolved.mediaType, resolved.suggestedExt);
        metadata = resolved.metadata;
      }

      return {
        success: true,
        message: this.successMessage(stored.mediaType),
        mediaType: stored.mediaType,
        downloadUrl: `${baseUrl}/storage/${stored.filename}`,
        thumbnail: metadata.thumbnail,
        metadata: {
          title: metadata.title || `${platform} Media`,
          duration: metadata.duration || 0,
          author: metadata.author || platform,
          thumbnail: metadata.thumbnail
        }
      };
    } catch (error: any) {
      if (error instanceof AppError) throw error;
      throw new DangerError(`Falha ao obter mídia: ${error.message}`, 500);
    }
  }

  async resolveMediaUrl(dto: DownloadRequestDTO): Promise<ResolvedMedia> {
    try {
      const { url, type, platform } = dto;

      if (!url) {
        throw new Error('URL é obrigatória para resolução de mídia.');
      }

      validateSafeUrl(url, { platform: platform as TrustedPlatform, fieldName: 'url' });

      if (platform === 'youtube') {
        return ytDlpService.resolve(url, type === 'audio' ? 'audio' : 'video');
      }

      const resolved = await this.resolveWithDevWorld(url, type, platform);

      return {
        directUrl: resolved.directUrl,
        mediaType: resolved.mediaType,
        suggestedExt: resolved.suggestedExt,
        metadata: resolved.metadata
      };
    } catch (error: any) {
      if (error instanceof AppError) throw error;
      throw new DangerError(`Falha ao resolver mídia: ${error.message}`, 500);
    }
  }

  private successMessage(mediaType: MediaType): string {
    if (mediaType === 'video') return 'link do vídeo pronto para baixar!';
    if (mediaType === 'audio') return 'link do áudio pronto para baixar!';
    if (mediaType === 'gif') return 'gif baixado com sucesso!';
    return 'imagem baixada com sucesso!';
  }

  private parseDuration(value: unknown): number {
    if (typeof value === 'number') return value;
    if (typeof value !== 'string') return 0;
    const parts = value.split(':').map(Number);
    return parts.every(Number.isFinite) ? parts.reduce((total, part) => total * 60 + part, 0) : 0;
  }

  /**
   * Baixa vídeo/áudio do YouTube pelo extrator local (sem chave, sem
   * conta): vídeo resolve a URL direta e é entregue por referência,
   * áudio é baixado e convertido para MP3 agora (mesmo modelo do
   * SoundCloud), porque o link direto expira rápido e o formato varia.
   * Se o extrator local falhar (resposta do YouTube sem formatos
   * reproduzíveis a partir de IPs de nuvem), usa o espelho público de
   * vídeos como fallback, baixando e juntando os fluxos com ffmpeg.
   */
  private async downloadYouTube(
    videoUrl: string,
    mediaType: 'video' | 'audio',
    baseUrl: string,
    fallbackMeta: MediaMetadata,
    mp3Only = false
  ): Promise<DownloadResponseDTO> {
    if (mediaType === 'audio' && mp3Only) {
      // Play áudio entrega só o MP3 do vídeo encontrado: uma única
      // extração baixa a faixa de áudio e converte, sem resolução em
      // paralelo disputando o limite de extrações.
      const tmpBase = join(getTempDir(), `youtube-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
      try {
        const produced = await ytDlpService.downloadAudioMp3(videoUrl, tmpBase);
        const stored = await storageService.registerLocalFile(produced, 'audio', 'mp3');
        return this.audioResponse(baseUrl, stored, fallbackMeta);
      } catch {
        Logger.warning('Download MP3 falhou; usando espelho público.', 'YouTubeDownloader');
        return this.downloadYouTubeViaMirror(videoUrl, 'audio', baseUrl, fallbackMeta);
      }
    }
    if (mediaType === 'audio') {
      // Arquivo baixado, não por referência: a origem estrangula a
      // entrega direta e o áudio chegava truncado. Metadados do link
      // direto vêm de consulta rápida em paralelo.
      const tmpBase = join(getTempDir(), `youtube-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
      try {
        const [produced, oembedMeta] = await Promise.all([
          ytDlpService.downloadAudioBest(videoUrl, tmpBase),
          fallbackMeta.title ? Promise.resolve<MediaMetadata>({}) : this.fetchYouTubeOembed(videoUrl)
        ]);
        const stored = await storageService.registerLocalFile(produced.path, 'audio', produced.extension);
        return this.audioResponse(baseUrl, stored, this.mergeMeta(oembedMeta, fallbackMeta));
      } catch {
        Logger.warning('Extrator local de áudio falhou; usando espelho público.', 'YouTubeDownloader');
        return this.downloadYouTubeViaMirror(videoUrl, 'audio', baseUrl, fallbackMeta);
      }
    }

    // Vídeo com som: baixa e monta o MP4 (480p). Entregar por referência
    // não funciona — o formato progressivo com som é recusado pela
    // origem e os formatos maiores são só de vídeo, sem áudio. Os
    // metadados vêm da busca (play) ou de consulta rápida em paralelo
    // (link direto), sem uma segunda extração.
    try {
      const tmpBase = join(getTempDir(), `youtube-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
      const [produced, oembedMeta] = await Promise.all([
        ytDlpService.downloadVideoWithAudio(videoUrl, tmpBase),
        fallbackMeta.title ? Promise.resolve<MediaMetadata>({}) : this.fetchYouTubeOembed(videoUrl)
      ]);
      const meta = this.mergeMeta(oembedMeta, fallbackMeta);
      const stored = await storageService.registerLocalFile(produced, 'video', 'mp4');
      return {
        success: true,
        message: this.successMessage('video'),
        mediaType: 'video',
        downloadUrl: `${baseUrl}/storage/${stored.filename}`,
        thumbnail: meta.thumbnail,
        metadata: {
          title: meta.title || 'YouTube Video',
          duration: meta.duration || 0,
          author: meta.author || 'YouTube',
          thumbnail: meta.thumbnail
        }
      };
    } catch (error) {
      Logger.warning('Download de vídeo com som falhou; usando espelho público.', 'YouTubeDownloader');
      return this.downloadYouTubeViaMirror(videoUrl, 'video', baseUrl, fallbackMeta);
    }
  }

  /** Título/autor/capa do vídeo por consulta pública rápida (sem chave). */
  private async fetchYouTubeOembed(videoUrl: string): Promise<MediaMetadata> {
    try {
      const response = await fetch(
        `https://www.youtube.com/oembed?url=${encodeURIComponent(videoUrl)}&format=json`,
        { signal: AbortSignal.timeout(8_000), headers: { Accept: 'application/json' } }
      );
      if (!response.ok) return {};
      const data = await response.json() as Record<string, unknown>;
      return {
        title: typeof data.title === 'string' ? data.title : undefined,
        author: typeof data.author_name === 'string' ? data.author_name : undefined,
        thumbnail: typeof data.thumbnail_url === 'string' ? data.thumbnail_url : undefined
      };
    } catch {
      return {};
    }
  }

  /** Resposta padrão de áudio a partir do arquivo já armazenado. */
  private audioResponse(baseUrl: string, stored: StoredMedia, meta: MediaMetadata): DownloadResponseDTO {
    return {
      success: true,
      message: this.successMessage('audio'),
      mediaType: 'audio',
      downloadUrl: `${baseUrl}/storage/${stored.filename}`,
      thumbnail: meta.thumbnail,
      metadata: {
        title: meta.title || 'YouTube Audio',
        duration: meta.duration || 0,
        author: meta.author || 'YouTube',
        thumbnail: meta.thumbnail
      }
    };
  }

  private async downloadYouTubeViaMirror(
    videoUrl: string,
    mediaType: 'video' | 'audio',
    baseUrl: string,
    fallbackMeta: MediaMetadata
  ): Promise<DownloadResponseDTO> {
    // Orçamento total do espelho: sem ele, um espelho lento (fluxos
    // de vídeo/áudio lentos) deixava a requisição pendurada por 4 min
    // ou mais. Estourado o prazo, devolve 502 rápido; o trabalho em
    // andamento continua em segundo plano e limpa seus temporários.
    const MIRROR_BUDGET_MS = 150_000;
    const startedAt = Date.now();
    const elapsed = () => `${Date.now() - startedAt}ms`;
    const timeout = new Promise<never>((_, reject) => {
      const id = setTimeout(
        () => reject(new WarningError('Não foi possível obter este vídeo do YouTube agora.', 502)),
        MIRROR_BUDGET_MS
      );
      id.unref?.();
    });
    return Promise.race([this.downloadYouTubeViaMirrorInner(videoUrl, mediaType, baseUrl, fallbackMeta, elapsed), timeout]);
  }

  private async downloadYouTubeViaMirrorInner(
    videoUrl: string,
    mediaType: 'video' | 'audio',
    baseUrl: string,
    fallbackMeta: MediaMetadata,
    elapsed: () => string
  ): Promise<DownloadResponseDTO> {
    const videoId = this.extractYouTubeVideoId(videoUrl);
    if (!videoId) {
      throw new WarningError('Não foi possível obter este vídeo do YouTube agora.', 502);
    }
    const streams = await invidiousService.getStreams(videoId);
    Logger.info(`Espelho público resolveu os fluxos em ${elapsed()}.`, 'YouTubeDownloader');
    const meta = this.mergeMeta(fallbackMeta, {
      title: streams.title,
      duration: streams.duration,
      author: streams.author,
      thumbnail: streams.thumbnail
    });
    const tag = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    if (mediaType === 'audio') {
      const inputPath = join(getTempDir(), `yt-mirror-${tag}.m4a`);
      const outputPath = join(getTempDir(), `yt-mirror-${tag}.mp3`);
      try {
        await this.downloadToTemp(streams.audioUrl, inputPath, 100 * 1024 * 1024, 60_000);
        Logger.info(`Espelho público baixou o áudio em ${elapsed()}.`, 'YouTubeDownloader');
        await this.runFfmpeg(['-i', inputPath, '-vn', '-c:a', 'libmp3lame', '-b:a', '192k', outputPath], 60_000);
        const stored = await storageService.registerLocalFile(outputPath, 'audio', 'mp3');
        return {
          success: true,
          message: this.successMessage('audio'),
          mediaType: 'audio',
          downloadUrl: `${baseUrl}/storage/${stored.filename}`,
          thumbnail: meta.thumbnail,
          metadata: {
            title: meta.title || 'YouTube Audio',
            duration: meta.duration || 0,
            author: meta.author || 'YouTube',
            thumbnail: meta.thumbnail
          }
        };
      } finally {
        this.removeQuietly(inputPath);
      }
    }

    const videoPath = join(getTempDir(), `yt-mirror-${tag}.mp4`);
    const audioPath = join(getTempDir(), `yt-mirror-${tag}.m4a`);
    const outputPath = join(getTempDir(), `yt-mirror-${tag}-mux.mp4`);
    try {
      await this.downloadToTemp(streams.videoUrl, videoPath, 100 * 1024 * 1024, 90_000);
      Logger.info(`Espelho público baixou o vídeo em ${elapsed()}.`, 'YouTubeDownloader');
      await this.downloadToTemp(streams.audioUrl, audioPath, 100 * 1024 * 1024, 60_000);
      Logger.info(`Espelho público baixou o áudio em ${elapsed()}.`, 'YouTubeDownloader');
      await this.runFfmpeg(['-i', videoPath, '-i', audioPath, '-c', 'copy', '-movflags', '+faststart', outputPath], 60_000);
      Logger.info(`Espelho público concluiu a montagem em ${elapsed()}.`, 'YouTubeDownloader');
      const stored = await storageService.registerLocalFile(outputPath, 'video', 'mp4');
      return {
        success: true,
        message: this.successMessage('video'),
        mediaType: 'video',
        downloadUrl: `${baseUrl}/storage/${stored.filename}`,
        thumbnail: meta.thumbnail,
        metadata: {
          title: meta.title || 'YouTube Video',
          duration: meta.duration || 0,
          author: meta.author || 'YouTube',
          thumbnail: meta.thumbnail
        }
      };
    } finally {
      this.removeQuietly(videoPath);
      this.removeQuietly(audioPath);
    }
  }

  private extractYouTubeVideoId(url: string): string | undefined {
    try {
      const parsed = new URL(url);
      const host = parsed.hostname.toLowerCase();
      if (host === 'youtu.be') {
        const id = parsed.pathname.replace(/^\//, '').split('/')[0];
        return /^[A-Za-z0-9_-]{6,}$/.test(id) ? id : undefined;
      }
      if (/(^|\.)youtube\.com$/.test(host) || /(^|\.)music\.youtube\.com$/.test(host)) {
        const id = parsed.searchParams.get('v')
          || parsed.pathname.split('/').filter(Boolean).pop();
        return id && /^[A-Za-z0-9_-]{6,}$/.test(id) ? id : undefined;
      }
    } catch { /* url inválida abaixo */ }
    return undefined;
  }

  private async downloadToTemp(url: string, filePath: string, maxBytes: number, timeoutMs = 120_000): Promise<void> {
    let response: Response;
    try {
      response = await fetchSafeUrl(url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          Accept: '*/*'
        },
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch (error) {
      // AbortSignal.timeout estoura como TimeoutError: é falha de origem
      // lenta, não erro interno — devolve 504 em vez de 500.
      if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
        throw new DangerError('O download da mídia excedeu o tempo limite.', 504);
      }
      throw error;
    }
    if (!response.ok || !response.body) {
      throw new WarningError(`Falha ao baixar a mídia (HTTP ${response.status}).`, 502);
    }
    const declared = Number(response.headers.get('content-length') || 0);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body.cancel().catch(() => undefined);
      throw new WarningError('A mídia excede o limite permitido.', 400);
    }
    const reader = response.body.getReader();
    const stream = createWriteStream(filePath);
    let written = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        written += value.byteLength;
        if (written > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new WarningError('A mídia excede o limite permitido.', 400);
        }
        await new Promise<void>((resolveWrite, rejectWrite) => {
          stream.write(value, error => (error ? rejectWrite(error) : resolveWrite()));
        });
      }
    } catch (error) {
      // O sinal de tempo também pode estourar no meio da leitura do corpo.
      if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
        throw new DangerError('O download da mídia excedeu o tempo limite.', 504);
      }
      throw error;
    } finally {
      await new Promise<void>(resolveClose => stream.end(() => resolveClose()));
    }
  }

  private async runFfmpeg(args: string[], timeoutMs = 120_000): Promise<void> {
    const ffmpeg = Bun.which('ffmpeg');
    if (!ffmpeg) throw new DangerError('ffmpeg não encontrado para montar a mídia.', 502);
    const proc = Bun.spawn([ffmpeg, '-y', '-nostdin', '-hide_banner', '-loglevel', 'error', ...args], {
      stdout: 'ignore',
      stderr: 'pipe'
    });
    let timedOut = false;
    const timeout = setTimeout(() => { timedOut = true; proc.kill(); }, timeoutMs);
    timeout.unref?.();
    const stderr = await new Response(proc.stderr).text();
    const exitCode = await proc.exited;
    clearTimeout(timeout);
    if (timedOut) throw new DangerError('A montagem da mídia excedeu o tempo limite.', 504);
    if (exitCode !== 0) {
      Logger.warning(`ffmpeg falhou: ${stderr.split('\n').pop() || 'erro desconhecido'}`, 'YouTubeDownloader');
      throw new WarningError('Não foi possível montar o arquivo de mídia.', 502);
    }
  }

  private removeQuietly(filePath: string): void {
    try { unlinkSync(filePath); } catch { /* arquivo pode não existir */ }
  }

  private mergeMeta(fallback: MediaMetadata, primary: MediaMetadata): MediaMetadata {
    return {
      title: primary.title || fallback.title,
      duration: primary.duration || fallback.duration,
      author: primary.author || fallback.author,
      thumbnail: primary.thumbnail || fallback.thumbnail
    };
  }

  private async respondWithRemote(resolved: ResolvedMedia, baseUrl: string): Promise<DownloadResponseDTO> {
    const stored = await storageService.registerRemote(resolved.directUrl, resolved.mediaType, resolved.suggestedExt);
    return {
      success: true,
      message: this.successMessage(stored.mediaType),
      mediaType: stored.mediaType,
      downloadUrl: `${baseUrl}/storage/${stored.filename}`,
      thumbnail: resolved.metadata.thumbnail,
      metadata: {
        title: resolved.metadata.title || 'Media',
        duration: resolved.metadata.duration || 0,
        author: resolved.metadata.author || 'Media',
        thumbnail: resolved.metadata.thumbnail
      }
    };
  }

  /**
   * Entrega o vídeo garantindo faixa de áudio: arquivo combinado vai
   * por referência; fluxo de vídeo mudo com áudio separado é baixado
   * e montado antes de entregar. Nunca entrega vídeo sem som quando
   * a origem tem o áudio.
   */
  private async deliverVideo(resolved: ResolvedMedia, sourceUrl: string, baseUrl: string): Promise<DownloadResponseDTO> {
    if (resolved.separateAudioUrl && /^https:\/\//i.test(resolved.separateAudioUrl)) {
      const tag = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const videoPath = join(getTempDir(), `video-${tag}.mp4`);
      const audioPath = join(getTempDir(), `video-${tag}.m4a`);
      const outputPath = join(getTempDir(), `video-${tag}-mux.mp4`);
      try {
        await Promise.all([
          this.downloadToTemp(resolved.directUrl, videoPath, 200 * 1024 * 1024, 90_000),
          this.downloadToTemp(resolved.separateAudioUrl, audioPath, 100 * 1024 * 1024, 90_000)
        ]);
        await this.runFfmpeg(
          ['-i', videoPath, '-i', audioPath, '-c', 'copy', '-movflags', '+faststart', outputPath],
          60_000
        );
        const stored = await storageService.registerLocalFile(outputPath, 'video', 'mp4');
        return this.videoResponse(baseUrl, stored, resolved.metadata);
      } finally {
        this.removeQuietly(videoPath);
        this.removeQuietly(audioPath);
      }
    }

    if (resolved.needsMux && sourceUrl) {
      const tmpPath = join(getTempDir(), `video-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.mp4`);
      const produced = await ytDlpService.downloadVideoMuxed(sourceUrl, tmpPath);
      const stored = await storageService.registerLocalFile(produced, 'video', 'mp4');
      return this.videoResponse(baseUrl, stored, resolved.metadata);
    }

    return this.respondWithRemote(resolved, baseUrl);
  }

  private videoResponse(baseUrl: string, stored: StoredMedia, metadata: MediaMetadata): DownloadResponseDTO {
    return {
      success: true,
      message: this.successMessage('video'),
      mediaType: 'video',
      downloadUrl: `${baseUrl}/storage/${stored.filename}`,
      thumbnail: metadata.thumbnail,
      metadata: {
        title: metadata.title || 'Media',
        duration: metadata.duration || 0,
        author: metadata.author || 'Media',
        thumbnail: metadata.thumbnail
      }
    };
  }

  /**
   * Álbum/carrossel do Instagram: todas as imagens na ordem da
   * publicação, cada uma hospedada em /storage/. Post de imagem
   * única devolve a lista com um item. downloadUrl é a primeira
   * imagem, para compatibilidade com quem já consome o recurso.
   */
  private async downloadInstagramAlbum(url: string, baseUrl: string): Promise<DownloadResponseDTO> {
    let imageUrls: string[] = [];
    let metadata: MediaMetadata = { title: 'Instagram Media', duration: 0, author: 'Instagram' };

    if (cobaltService.isConfigured()) {
      try {
        const result = await cobaltService.resolve(url, { downloadMode: 'auto' });
        if (result.status === 'picker') {
          imageUrls = result.picker
            .filter(item => item.type === 'photo' || item.type === 'gif')
            .map(item => item.url);
          metadata.thumbnail = result.picker.find(item => item.thumb)?.thumb;
        } else if (result.status === 'redirect' || result.status === 'tunnel') {
          imageUrls = [result.url];
        }
      } catch {
        Logger.warning('Resolução externa do álbum falhou; usando extrator local.', 'InstagramDownloader');
      }
    }

    if (imageUrls.length === 0) {
      const shortcode = url.match(/instagram\.com\/(?:p|reel|tv)\/([A-Za-z0-9_-]{1,30})/i)?.[1];
      const codes = shortcode ? await ytDlpService.carouselChildCodes(url, shortcode) : [];
      if (codes.length > 1) {
        imageUrls = await instagramPhotoService.resolveAlbumPhotos(codes);
      }
    }

    if (imageUrls.length === 0) {
      const single = await this.resolveInstagramImage(url);
      imageUrls = [single.directUrl];
      metadata = single.metadata;
    }

    const storedImages = await Promise.all(
      imageUrls.slice(0, 20).map(imageUrl => storageService.registerRemote(imageUrl, 'image', 'jpg'))
    );
    const images = storedImages.map(stored => `${baseUrl}/storage/${stored.filename}`);

    return {
      success: true,
      message: images.length > 1 ? 'álbum baixado com sucesso!' : this.successMessage('image'),
      mediaType: 'image',
      downloadUrl: images[0],
      images,
      total: images.length,
      thumbnail: metadata.thumbnail,
      metadata: {
        title: metadata.title || 'Instagram Media',
        duration: 0,
        author: metadata.author || 'Instagram',
        thumbnail: metadata.thumbnail
      }
    };
  }

  /** Imagem de publicação pública do Facebook. */
  private async resolveFacebookImage(url: string): Promise<ResolvedMedia> {
    if (cobaltService.isConfigured()) {
      try {
        const result = await cobaltService.resolve(url, { downloadMode: 'auto' });
        if (result.status === 'picker') {
          const item = cobaltService.pickItem(result.picker, 'photo');
          if (item) {
            return { mediaType: 'image', directUrl: item.url, metadata: { title: 'Facebook Media', duration: 0, author: 'Facebook', thumbnail: item.thumb } };
          }
        }
        if (result.status === 'redirect' || result.status === 'tunnel') {
          return { mediaType: 'image', directUrl: result.url, metadata: { title: 'Facebook Media', duration: 0, author: 'Facebook' } };
        }
      } catch {
        Logger.warning('Resolução externa do Facebook falhou; usando galeria local.', 'FacebookDownloader');
      }
    }

    const urls = await ytDlpService.galleryDlUrls(url);
    const imageUrl = urls.find(candidate => /\.(?:jpe?g|png|webp)(?:[?#]|$)/i.test(candidate));
    if (imageUrl) {
      return { mediaType: 'image', directUrl: imageUrl, metadata: { title: 'Facebook Media', duration: 0, author: 'Facebook' } };
    }
    throw new WarningError('Não foi possível obter a imagem desta publicação do Facebook.', 502);
  }

  private async resolveInstagramVideo(url: string): Promise<ResolvedMedia> {
    if (cobaltService.isConfigured()) {
      try {
        const result = await cobaltService.resolve(url, { downloadMode: 'auto' });
        if (result.status === 'redirect' || result.status === 'tunnel') {
          return { mediaType: 'video', directUrl: result.url, suggestedExt: 'mp4', separateAudioUrl: result.audio, metadata: { title: 'Instagram Media', duration: 0, author: 'Instagram' } };
        }
        if (result.status === 'picker') {
          const item = cobaltService.pickItem(result.picker, 'video');
          if (item) {
            return { mediaType: item.type === 'gif' ? 'gif' : 'video', directUrl: item.url, suggestedExt: 'mp4', metadata: { title: 'Instagram Media', duration: 0, author: 'Instagram', thumbnail: item.thumb } };
          }
        }
      } catch (error) {
        Logger.warning('Resolução externa do Instagram falhou; usando extrator local.', 'InstagramDownloader');
      }
    }
    return ytDlpService.resolve(url, 'video');
  }

  private async resolveInstagramImage(url: string): Promise<ResolvedMedia> {
    if (cobaltService.isConfigured()) {
      try {
        const result = await cobaltService.resolve(url, { downloadMode: 'auto' });
        if (result.status === 'redirect' || result.status === 'tunnel') {
          return { mediaType: 'image', directUrl: result.url, metadata: { title: 'Instagram Media', duration: 0, author: 'Instagram' } };
        }
        if (result.status === 'picker') {
          const item = cobaltService.pickItem(result.picker, 'photo');
          if (item) {
            return { mediaType: 'image', directUrl: item.url, metadata: { title: 'Instagram Media', duration: 0, author: 'Instagram', thumbnail: item.thumb } };
          }
        }
      } catch (error) {
        Logger.warning('Resolução externa do Instagram falhou; usando extrator local.', 'InstagramDownloader');
      }
    }

    try {
      return await instagramPhotoService.resolvePhoto(url);
    } catch (error) {
      Logger.warning('Scraper de foto do Instagram falhou; tentando galeria local.', 'InstagramDownloader');
    }

    const urls = await ytDlpService.galleryDlUrls(url);
    const imageUrl = urls.find(candidate => /\.(?:jpe?g|png|webp)(?:[?#]|$)/i.test(candidate));
    if (imageUrl) {
      return { mediaType: 'image', directUrl: imageUrl, metadata: { title: 'Instagram Media', duration: 0, author: 'Instagram' } };
    }
    throw new WarningError('Não foi possível obter a foto deste post do Instagram.', 502);
  }

  private async resolveFacebookVideo(url: string): Promise<ResolvedMedia> {
    if (cobaltService.isConfigured()) {
      try {
        const result = await cobaltService.resolve(url, { downloadMode: 'auto' });
        if (result.status === 'redirect' || result.status === 'tunnel') {
          return { mediaType: 'video', directUrl: result.url, suggestedExt: 'mp4', separateAudioUrl: result.audio, metadata: { title: 'Facebook Video', duration: 0, author: 'Facebook' } };
        }
        if (result.status === 'picker') {
          const item = cobaltService.pickItem(result.picker, 'video');
          if (item) {
            return { mediaType: 'video', directUrl: item.url, suggestedExt: 'mp4', metadata: { title: 'Facebook Video', duration: 0, author: 'Facebook', thumbnail: item.thumb } };
          }
        }
      } catch (error) {
        Logger.warning('Resolução externa do Facebook falhou; usando extrator local.', 'FacebookDownloader');
      }
    }
    return ytDlpService.resolve(url, 'video');
  }

  private async downloadSoundCloudAudio(url: string, baseUrl: string): Promise<DownloadResponseDTO> {
    // Os links de stream do SoundCloud são listas HLS (não o arquivo):
    // não há entrega por referência aqui. O áudio é baixado agora, sem
    // reconversão quando a origem já entrega AAC (.m4a) e com os
    // fragmentos em paralelo — ~8s medidos, contra ~22s do MP3
    // recodificado; o MP3 segue como fallback se a extração rápida
    // falhar.
    const tmpBase = join(getTempDir(), `soundcloud-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    const [metadata, produced] = await Promise.all([
      ytDlpService.resolve(url, 'audio').then(
        resolved => resolved.metadata,
        () => ({ title: 'SoundCloud Audio', duration: 0, author: 'SoundCloud' }) as MediaMetadata
      ),
      ytDlpService.downloadAudioBest(url, tmpBase)
    ]);
    const stored = await storageService.registerLocalFile(produced.path, 'audio', produced.extension);
    return {
      success: true,
      message: this.successMessage('audio'),
      mediaType: 'audio',
      downloadUrl: `${baseUrl}/storage/${stored.filename}`,
      thumbnail: metadata.thumbnail,
      metadata: {
        title: metadata.title || 'SoundCloud Audio',
        duration: metadata.duration || 0,
        author: metadata.author || 'SoundCloud',
        thumbnail: metadata.thumbnail
      }
    };
  }

  private async resolvePinterestMedia(url: string, type: string): Promise<ResolvedMedia | undefined> {
    if (type === 'audio') return undefined;

    try {
      const res = await fetchSafeUrl(url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, Gecko) Chrome/120.0.0.0 Safari/537.36',
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8'
        },
        signal: AbortSignal.timeout(2_200)
      });

      const html = await readTextWithLimit(res, MAX_PINTEREST_PAGE_BYTES);

      if (type === 'video') {
        const videoMatch = html.match(/<meta property="og:video" content="([^"]+)"/i) ||
                           html.match(/<meta property="og:video:secure_url" content="([^"]+)"/i) ||
                           html.match(/"video_list":\s*\{[^}]*"v720P":\s*\{\s*"url":\s*"([^"]+)"/i);

        if (videoMatch && videoMatch[1]) {
          return {
            mediaType: 'video',
            directUrl: videoMatch[1].replace(/\\/g, ''),
            suggestedExt: 'mp4',
            metadata: { title: 'Pinterest Video', duration: 0, author: 'Pinterest' }
          };
        }

        return undefined;
      }

      const imageMatch = html.match(/<meta property="og:image" content="([^"]+)"/i) ||
                         html.match(/<meta name="twitter:image:src" content="([^"]+)"/i) ||
                         html.match(/"images":\s*\{[^}]*"orig":\s*\{\s*"url":\s*"([^"]+)"/i) ||
                         html.match(/https:\/\/i\.pinimg\.com\/[0-9x]+\/[a-f0-9\/]+\.(?:jpg|jpeg|png|gif|webp)/i);

      if (!imageMatch || (!imageMatch[1] && !imageMatch[0])) {
        return undefined;
      }

      let imageUrl = (imageMatch[1] || imageMatch[0]).replace(/\\/g, '');
      imageUrl = imageUrl
        .replace(/\/236x\//g, '/originals/')
        .replace(/\/474x\//g, '/originals/')
        .replace(/\/564x\//g, '/originals/')
        .replace(/\/736x\//g, '/originals/');

      const isGif = type === 'gif' || imageUrl.toLowerCase().endsWith('.gif');

      return {
        mediaType: isGif ? 'gif' : 'image',
        directUrl: imageUrl,
        suggestedExt: isGif ? 'gif' : undefined,
        metadata: { title: 'Pinterest Media', duration: 0, author: 'Pinterest' }
      };
    } catch (err: any) {
      Logger.warning('Scraper do Pinterest falhou.', 'PinterestDownloader');
      return undefined;
    }
  }

  private async resolvePinterestWithFallback(url: string, type: string): Promise<ResolvedMedia | undefined> {
    if (type === 'audio') return undefined;

    // Scraper próprio primeiro: é o caminho mais rápido e já resolve
    // imagem, gif e vídeo a partir das tags da página do pin.
    const scraper = await this.resolvePinterestMedia(url, type);
    if (scraper) return scraper;

    if (cobaltService.isConfigured()) {
      try {
        const result = await cobaltService.resolve(url, { downloadMode: 'auto' });
        if (result.status === 'redirect' || result.status === 'tunnel') {
          const isGif = type === 'gif' || /\.gif(?:[?#]|$)/i.test(result.url);
          return {
            mediaType: type === 'video' ? 'video' : isGif ? 'gif' : 'image',
            directUrl: result.url,
            suggestedExt: type === 'video' ? 'mp4' : isGif ? 'gif' : undefined,
            metadata: { title: 'Pinterest Media', duration: 0, author: 'Pinterest' }
          };
        }
        if (result.status === 'picker') {
          const wanted = type === 'video' ? 'video' : type === 'gif' ? 'gif' : 'photo';
          const item = cobaltService.pickItem(result.picker, wanted);
          if (item) {
            return {
              mediaType: item.type === 'video' ? 'video' : item.type === 'gif' ? 'gif' : 'image',
              directUrl: item.url,
              suggestedExt: item.type === 'video' ? 'mp4' : item.type === 'gif' ? 'gif' : undefined,
              metadata: { title: 'Pinterest Media', duration: 0, author: 'Pinterest', thumbnail: item.thumb }
            };
          }
        }
      } catch (error) {
        Logger.warning('Resolução externa do Pinterest falhou; usando extrator local.', 'PinterestDownloader');
      }
    }

    try {
      if (type === 'video') {
        return await ytDlpService.resolve(url, 'video');
      }
      const urls = await ytDlpService.galleryDlUrls(url);
      const wanted = type === 'gif' ? /\.gif(?:[?#]|$)/i : /\.(?:jpe?g|png|webp|gif)(?:[?#]|$)/i;
      const imageUrl = urls.find(candidate => wanted.test(candidate));
      if (imageUrl) {
        const isGif = type === 'gif' || /\.gif(?:[?#]|$)/i.test(imageUrl);
        return {
          mediaType: isGif ? 'gif' : 'image',
          directUrl: imageUrl,
          suggestedExt: isGif ? 'gif' : undefined,
          metadata: { title: 'Pinterest Media', duration: 0, author: 'Pinterest' }
        };
      }
    } catch (error) {
      Logger.warning('Extrator local do Pinterest falhou.', 'PinterestDownloader');
    }

    return undefined;
  }

  private async resolveTikTokMedia(url: string, type: string): Promise<ResolvedMedia | undefined> {
    // A fonte alternativa de mídia do TikTok é lenta (~10s); usa timeout
    // maior e 1 retentativa em caso de tempo limite antes de desistir.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const res = await fetch('https://www.tikwm.com/api/', {
          method: 'POST',
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
            'Content-Type': 'application/x-www-form-urlencoded',
            'Referer': 'https://www.tikwm.com/',
            'Origin': 'https://www.tikwm.com'
          },
          body: new URLSearchParams({ url, hd: '1' }),
          signal: AbortSignal.timeout(slowMediaFetchTimeoutMs())
        });
        const json = (await res.json()) as any;
      if (json.code === 0 && json.data) {
        const cover = json.data.cover || json.data.origin_cover || json.data.music_info?.cover;
        if (type === 'audio') {
          return {
            mediaType: 'audio',
            directUrl: json.data.music,
            suggestedExt: 'mp3',
            metadata: {
              title: json.data.music_info?.title || json.data.title || 'TikTok Audio',
              duration: json.data.music_info?.duration || json.data.duration || 0,
              author: json.data.music_info?.author || json.data.author?.nickname || 'TikTok',
              thumbnail: cover
            }
          };
        }

        const videoUrl = json.data.play || json.data.wmplay;
        if (videoUrl) {
          return {
            mediaType: 'video',
            directUrl: videoUrl,
            suggestedExt: 'mp4',
            metadata: {
              title: json.data.title || 'TikTok Video',
              duration: json.data.duration || 0,
              author: json.data.author?.nickname || 'TikTok',
              thumbnail: cover
            }
          };
        }
      }
      // Resposta definitiva sem mídia: não há o que retentar.
      return undefined;
      } catch (err: any) {
        if (attempt === 0 && err instanceof Error && err.name === 'TimeoutError') continue;
        Logger.warning('Fallback TikWM falhou.', 'TikTokDownloader');
        return undefined;
      }
    }
    return undefined;
  }

  private async fetchYouTubeMetadata(url: string): Promise<MediaMetadata> {
    try {
      const response = await fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(url)}&format=json`, {
        signal: AbortSignal.timeout(1_200)
      });
      if (!response.ok) return {};
      const data = await response.json() as any;
      return {
        title: typeof data.title === 'string' ? data.title : undefined,
        author: typeof data.author_name === 'string' ? data.author_name : 'YouTube',
        thumbnail: typeof data.thumbnail_url === 'string' ? data.thumbnail_url : undefined
      };
    } catch {
      return {};
    }
  }

  private async resolveWithDevWorld(url: string, type: string, platform: string): Promise<ResolvedMedia> {
    if (platform === 'youtube') {
      const mediaType: MediaType = type === 'audio' ? 'audio' : 'video';
      const directUrl = devWorldBRService.youtubeMediaSource(url, mediaType);
      const metadata = await this.fetchYouTubeMetadata(url);
      return { mediaType, directUrl, suggestedExt: mediaType === 'audio' ? 'mp3' : 'mp4', metadata };
    }
    throw new WarningError('Esta mídia não está disponível pelo serviço de download.', 502);
  }

}

export class DownloaderService implements IDownloaderService {
  private target: BaseDownloaderService;

  constructor() {
    this.target = new BaseDownloaderService();

    return new Proxy(this, {
      get(serviceTarget, prop, receiver) {
        if (prop === 'processDownload') {
          return async (dto: DownloadRequestDTO, context?: DownloadContext) => {
            const startTime = performance.now();
            Logger.info(`Processando download: ${dto.platform} (${dto.type})`, 'DownloaderService');

            const result = await serviceTarget.target.processDownload(dto, context);

            const duration = (performance.now() - startTime).toFixed(2);
            Logger.success(`Download concluído em ${duration}ms`, 'DownloaderService');
            return result;
          };
        }
        if (prop === 'resolveMediaUrl') {
          return (dto: DownloadRequestDTO) => serviceTarget.target.resolveMediaUrl(dto);
        }
        if (prop in serviceTarget.target && !(prop in serviceTarget)) {
          return Reflect.get(serviceTarget.target, prop);
        }
        return Reflect.get(serviceTarget, prop, receiver);
      }
    });
  }

  async processDownload(dto: DownloadRequestDTO, context?: DownloadContext): Promise<DownloadResponseDTO> {
    return this.target.processDownload(dto, context);
  }

  async resolveMediaUrl(dto: DownloadRequestDTO): Promise<ResolvedMedia> {
    return this.target.resolveMediaUrl(dto);
  }
}
