import { IDownloaderService, MediaMetadata, ResolvedMedia } from '@interface/IDownload';
import { DownloadContext, DownloadRequestDTO, DownloadResponseDTO } from '@apptypes/download.type';
import { AppError, WarningError, DangerError } from '@errors/index';
import { Logger } from '@utils/logger';
import { MediaType, StoredMedia, storageService } from '@services/storage.service';
import { fetchSafeUrl, validateSafeUrl, TrustedPlatform } from '@utils/urlSecurity.util';
import { devWorldBRService } from '@services/devworldbr.service';
import { cobaltService } from '@services/cobalt.service';
import { ytDlpService } from '@services/ytdlp.service';
import { instagramPhotoService } from '@services/instagramPhoto.service';
import { slowMediaFetchTimeoutMs } from '@utils/timeout.util';
import { readTextWithLimit } from '@utils/responseLimit.util';
import { getTempDir } from '@utils/temp.util';
import { join } from 'node:path';

const MAX_PINTEREST_PAGE_BYTES = 10 * 1024 * 1024;

class BaseDownloaderService implements IDownloaderService {
  async processDownload(dto: DownloadRequestDTO, context?: DownloadContext): Promise<DownloadResponseDTO> {
    try {
      const baseUrl = (context?.baseUrl || process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');
      const { url, name, platform, type } = dto;

      if (url) validateSafeUrl(url, { platform: platform as TrustedPlatform, fieldName: 'url' });

      let stored: StoredMedia;
      let metadata: MediaMetadata;

      if (type === 'video' || type === 'audio') {
        if (platform === 'youtube' && name?.trim()) {
          const search: any = await devWorldBRService.ytSearch(name.trim().slice(0, 500));
          const entries = Array.isArray(search.data) ? search.data : Array.isArray(search.results) ? search.results : [];
          const item = entries.find((entry: any) => entry?.tipo !== 'live' && (entry?.link || entry?.url));
          const videoUrl = item?.link || item?.url;
          if (!videoUrl) throw new WarningError('Não foi possível encontrar o vídeo para o nome informado.', 404);

          const mediaType: MediaType = type === 'audio' ? 'audio' : 'video';
          const sourceUrl = devWorldBRService.youtubeMediaSource(videoUrl, mediaType);
          const downloaded = await storageService.registerRemote(
            sourceUrl,
            mediaType,
            mediaType === 'audio' ? 'mp3' : 'mp4'
          );
          const title = item?.titulo || item?.title || name.trim();
          const thumbnail = item?.imagen || item?.thumbnail;
          const author = item?.autor?.nome || item?.canal || item?.author || 'YouTube';
          const duration = this.parseDuration(item?.duracao) || Number(item?.segundos) || 0;

          return {
            success: true,
            message: this.successMessage(mediaType),
            mediaType,
            downloadUrl: `${baseUrl}/storage/${downloaded.filename}`,
            thumbnail,
            metadata: { title, duration, author, thumbnail }
          };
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
          return this.respondWithRemote(resolved, baseUrl);
        }

        if (platform === 'facebook') {
          const resolved = await this.resolveFacebookVideo(url || '');
          return this.respondWithRemote(resolved, baseUrl);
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
        let resolved: ResolvedMedia | undefined | null;
        if (platform === 'instagram') {
          resolved = await this.resolveInstagramImage(url || '');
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

  private async resolveInstagramVideo(url: string): Promise<ResolvedMedia> {
    if (cobaltService.isConfigured()) {
      try {
        const result = await cobaltService.resolve(url, { downloadMode: 'auto' });
        if (result.status === 'redirect' || result.status === 'tunnel') {
          return { mediaType: 'video', directUrl: result.url, suggestedExt: 'mp4', metadata: { title: 'Instagram Media', duration: 0, author: 'Instagram' } };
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
          return { mediaType: 'video', directUrl: result.url, suggestedExt: 'mp4', metadata: { title: 'Facebook Video', duration: 0, author: 'Facebook' } };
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
    // Os links de stream do SoundCloud expiram rápido: o áudio é baixado
    // agora, em vez de guardar só a referência para depois.
    const tmpPath = join(getTempDir(), `soundcloud-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.mp3`);
    const [metadata, produced] = await Promise.all([
      ytDlpService.resolve(url, 'audio').then(
        resolved => resolved.metadata,
        () => ({ title: 'SoundCloud Audio', duration: 0, author: 'SoundCloud' }) as MediaMetadata
      ),
      ytDlpService.downloadAudio(url, tmpPath)
    ]);
    const stored = await storageService.registerLocalFile(produced, 'audio', 'mp3');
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
