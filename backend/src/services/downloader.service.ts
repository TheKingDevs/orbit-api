import { IDownloaderService, MediaMetadata, ResolvedMedia } from '@interface/IDownload';
import { markCacheHit } from '@utils/cacheHit.util';
import { DownloadContext, DownloadRequestDTO, DownloadResponseDTO } from '@apptypes/download.type';
import { AppError, WarningError, DangerError } from '@errors/index';
import { Logger } from '@utils/logger';
import { MediaType, StoredMedia, storageService } from '@services/storage.service';
import { fetchSafeUrl, validateSafeUrl, TrustedPlatform } from '@utils/urlSecurity.util';
import { devWorldBRService, isProviderRouteFailure } from '@services/devworldbr.service';
import { audioAlreadyMp3, probeMediaFile, videoAlreadyWithinCeiling } from '@utils/mediaProbe.util';
import { hedgedDownload } from '@utils/async.util';
import { cobaltService, isAcceptedResolvedUrl, ownInstanceAudioBitrate, ownInstanceVideoQuality } from '@services/cobalt.service';
import { extractorFailureDetailOf, ytDlpService } from '@services/ytdlp.service';
import { clearMirrorStreamsCache, invidiousService } from '@services/invidious.service';
import { instagramPhotoService } from '@services/instagramPhoto.service';
import { slowMediaFetchTimeoutMs } from '@utils/timeout.util';
import { readJsonWithLimit, readTextWithLimit } from '@utils/responseLimit.util';
import { getTempDir } from '@utils/temp.util';
import { TtlCache, canonicalMediaUrl, hashParams, shareInflight, estimatedByteSize } from '@utils/ttlCache.util';
import { extractPinterestPinId, parsePinterestPin, parsePinterestPinInfo, parsePinterestWidgetPin, type PinterestPinMedia } from '@utils/pinterestPin.util';
import { isInstagramVideoUrl, isMediaTypeMismatch, mediaTypeMismatch } from '@utils/mediaMismatch.util';
import { cleanMetadata } from '@utils/metadata.util';
import { ownInstanceCircuit, providerMediaCircuit, youtubeMirrorCircuit, youtubeOriginCircuit } from '@utils/originCircuit.util';
import { facebookPublicAttempts, isFacebookPhotoUrl, isFacebookVideoUrl, parseFacebookPublicPage, type FacebookPublicMedia } from '@utils/facebookPublic.util';
import { isSoundCloudShortUrl, normalizeSoundCloudTrackUrl } from '@utils/soundcloudUrl.util';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { childProcessEnv } from '@utils/subprocess.util';
import { runHeavyWork } from '@utils/heavyWork.util';
import { createWriteStream, statSync, unlinkSync } from 'node:fs';
import { childThreadCount, lowPriorityArgv } from '@utils/cpuBudget.util';

const MAX_PINTEREST_PAGE_BYTES = 10 * 1024 * 1024;

/**
 * Cache de downloads resolvidos (25 min, 200 entradas): repetir a mesma
 * mídia ou o mesmo nome devolve o mesmo arquivo já resolvido, sem tocar
 * na origem de novo. O arquivo em /storage/ vive 30 min, então a
 * entrada do cache sempre aponta para um arquivo ainda válido. A chave
 * é a identidade canônica do conteúdo: variações do mesmo link
 * (rastreamento, host alternativo, formato curto) compartilham a
 * entrada. Só sucessos são guardados; falhas nunca entram no cache.
 */
const resolvedDownloadCache = new TtlCache<{
  filename: string;
  mediaType: MediaType;
  thumbnail?: string;
  metadata: MediaMetadata;
  imageFilenames?: string[];
}>(25 * 60 * 1000, 200, 4 * 1024 * 1024, estimatedByteSize);

/** Resoluções em andamento, por chave: pedidos iguais compartilham uma só. */
const inflightDownloads = new Map<string, Promise<DownloadResponseDTO>>();

/**
 * Ocupação real do serviço (429 do orçamento global): nunca vira
 * erro genérico de download nos caminhos de reserva. Quem recebe
 * precisa saber que é espera, não que a mídia falhou — e tentar de
 * novo pelo caminho de reserva só disputaria o mesmo orçamento.
 */
function isBusyError(error: unknown): boolean {
  return (error as { statusCode?: number } | null)?.statusCode === 429;
}

/**
 * Pin resolvido reaproveitado entre tipos: pedir imagem e depois gif
 * (ou vídeo) do mesmo pin não relê a página nem a fonte leve.
 */
const pinterestPinCache = new TtlCache<PinterestPinMedia>(10 * 60 * 1000, 200, 4 * 1024 * 1024, estimatedByteSize);

export function downloadCacheKey(dto: DownloadRequestDTO): string {
  const url = dto.url?.trim();
  // Qualidade diferente é arquivo diferente: entra na chave, senão o
  // cache devolveria a qualidade anterior sem aviso.
  if (url) return hashParams(['url', dto.platform, dto.type, dto.quality ?? '', canonicalMediaUrl(url)]);
  const name = dto.name?.trim().toLowerCase().replace(/\s+/g, ' ') ?? '';
  return hashParams(['name', dto.platform, dto.type, dto.quality ?? '', name]);
}

/** Invalida o cache de downloads (ex.: testes ou mudança de comportamento). */
export function clearResolvedDownloadCache(): void {
  resolvedDownloadCache.clear();
  pinterestPinCache.clear();
}

/**
 * URL do vídeo do TikTok na melhor variante sem marca d'água
 * (exportada para testes). A fonte devolve três variantes: a comum
 * (medido: 576×1024, ~256k de vídeo e ~33k de áudio — qualidade
 * ruim), a HD (1080×1920, ~1.060k de vídeo e ~78k de áudio, ainda
 * leve: ~1,6 MB num vídeo de 11s) e a com marca d'água. A HD é o
 * ponto de equilíbrio: qualidade boa sem custo de tempo relevante,
 * já que a entrega é por referência. Sem HD, cai para a comum;
 * a com marca d'água é o último recurso.
 */
export function pickTikTokVideoUrl(data: any): string | undefined {
  const candidates = [data?.hdplay, data?.play, data?.wmplay];
  return candidates.find(
    (candidate): candidate is string => typeof candidate === 'string' && /^https:\/\//i.test(candidate)
  );
}

/**
 * Título/descrição real da publicação do TikTok (exportada para
 * testes): a fonte traz em `title`, em `desc` ou nos trechos de
 * `content_desc`, conforme a publicação. Vídeo sem descrição
 * devolve undefined — título genérico inventado não é dado real, e
 * o nome da música não é o título do vídeo.
 */
export function extractTikTokTitle(data: any): string | undefined {
  const direct = [data?.title, data?.desc]
    .find((value): value is string => typeof value === 'string' && value.trim().length > 0);
  if (direct) return direct.trim().slice(0, 500);
  if (Array.isArray(data?.content_desc)) {
    const parts = data.content_desc
      .map((part: any) => typeof part === 'string'
        ? part
        : typeof part?.desc === 'string'
          ? part.desc
          : typeof part?.text === 'string'
            ? part.text
            : '')
      .map((part: string) => part.trim())
      .filter(Boolean);
    if (parts.length > 0) return parts.join(' ').slice(0, 500);
  }
  return undefined;
}

/** Recurso de vídeo por nome (play) ou por link (download direto). */
export type YouTubeDownloadSource = 'play' | 'link';
export type YouTubeFailureKind = 'refused' | 'timeout' | 'unavailable' | 'failed';

/**
 * Mensagem de falha do play/download por link: simples, profissional
 * e diferente por recurso — diz o que aconteceu (a origem recusando
 * pedidos deste servidor, o prazo, o conteúdo indisponível) sem
 * expor bastidor. Recusa conhecida não sugere trabalho: a
 * alternativa de rede já foi tentada aqui e o trabalho repetiria o
 * mesmo caminho; só o prazo sugere, porque o trabalho tem teto
 * maior. Dentro do trabalho, nunca sugere trabalho.
 */
export function youtubeFailureMessage(
  source: YouTubeDownloadSource,
  mediaType: 'audio' | 'video',
  isJob: boolean,
  kind: YouTubeFailureKind
): string {
  const subject = source === 'play'
    ? (mediaType === 'audio' ? 'a música encontrada' : 'o vídeo encontrado')
    : (mediaType === 'audio' ? 'o áudio deste link' : 'o vídeo deste link');
  const origin = mediaType === 'audio' ? 'A origem do áudio' : 'A origem do vídeo';
  if (kind === 'refused') {
    return `${origin} está recusando pedidos deste servidor agora, então ${subject} não pôde ser baixad${mediaType === 'audio' && source === 'play' ? 'a' : 'o'}. Tente novamente mais tarde.`;
  }
  if (kind === 'timeout') {
    const base = source === 'play'
      ? `${mediaType === 'audio' ? 'A música' : 'O vídeo'} foi encontrad${mediaType === 'audio' ? 'a' : 'o'}, mas ${mediaType === 'audio' ? 'o áudio' : 'o vídeo'} não ficou pronto dentro do tempo limite.`
      : `${mediaType === 'audio' ? 'O áudio' : 'O vídeo'} deste link não ficou pronto dentro do tempo limite.`;
    return isJob
      ? `${base} Tente novamente mais tarde.`
      : `${base} Tente novamente em instantes ou envie como trabalho em POST /api/jobs.`;
  }
  if (kind === 'unavailable') {
    return source === 'play'
      ? 'O vídeo encontrado para este nome não está disponível para download (pode ser privado, restrito ou ter sido removido). Tente outro nome.'
      : 'Este conteúdo não está disponível para download (pode ser privado, restrito ou ter sido removido). Confira o link ou tente outro vídeo.';
  }
  return `Não foi possível baixar ${subject} agora. Tente novamente ${isJob ? 'mais tarde' : 'em instantes'}.`;
}

/**
 * Orçamento total do play/download por link, já descontando o que
 * a busca do play gastou. No trabalho, o vídeo fica abaixo do teto
 * da fila de downloads (90s) com folga: com os dois vencendo
 * juntos, a fila ganhava a corrida e o erro virava o genérico
 * "trabalho excedeu o tempo limite", perdendo a mensagem do
 * recurso. A folga é só de relógio — concorrência e memória da
 * fila não mudam.
 */
export function youtubeDownloadBudgetMs(
  isJob: boolean,
  mediaType: 'audio' | 'video',
  elapsedMs = 0
): number {
  const capMs = isJob
    ? (mediaType === 'audio' ? 60_000 : 80_000)
    : (mediaType === 'audio' ? 42_000 : 52_000);
  const budgetMs = Math.max(12_000, capMs - elapsedMs);
  // O piso de 12s não pode empurrar o total para cima do teto da
  // fila quando a busca já gastou quase tudo: no trabalho, o total
  // (busca + orçamento) fica em 85s no máximo, com 5s de folga.
  return isJob ? Math.min(budgetMs, Math.max(3_000, 85_000 - elapsedMs)) : budgetMs;
}

class BaseDownloaderService implements IDownloaderService {
  async processDownload(dto: DownloadRequestDTO, context?: DownloadContext): Promise<DownloadResponseDTO> {
    const baseUrl = (context?.baseUrl || process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');
    const cacheKey = downloadCacheKey(dto);
    const cached = resolvedDownloadCache.get(cacheKey);
    if (cached) { markCacheHit(); return this.cachedResponse(cached, baseUrl); }

    // Pedidos iguais simultâneos compartilham uma única resolução:
    // sem isso, cada repetição durante a espera disparava a própria
    // extração/download e disputava o limite de concorrência. Com
    // sinal de cancelamento (trabalho), o pedido roda sozinho para
    // o cancelamento de um não derrubar os demais.
    if (!context?.signal) {
      const shared = await shareInflight(inflightDownloads, cacheKey, () =>
        this.resolveAndCache(dto, context, cacheKey)
      );
      const nowCached = resolvedDownloadCache.get(cacheKey);
      // Reconstrói com a base deste pedido, mas não é hit de cache:
      // quem esperou a resolução paga a requisição normalmente.
      return nowCached ? this.cachedResponse(nowCached, baseUrl, false) : shared;
    }
    return this.resolveAndCache(dto, context, cacheKey);
  }

  private cachedResponse(
    cached: { filename: string; mediaType: MediaType; thumbnail?: string; metadata: MediaMetadata; imageFilenames?: string[] },
    baseUrl: string,
    isHit = true
  ): DownloadResponseDTO {
    return {
      success: true,
      message: cached.imageFilenames && cached.imageFilenames.length > 1
        ? 'álbum baixado com sucesso!'
        : this.successMessage(cached.mediaType),
      mediaType: cached.mediaType,
      downloadUrl: storageService.signedUrl(baseUrl, cached.filename),
      ...(cached.imageFilenames
        ? {
            images: cached.imageFilenames.map(name => storageService.signedUrl(baseUrl, name)),
            total: cached.imageFilenames.length
          }
        : {}),
      thumbnail: cached.thumbnail ?? null,
      ...(isHit ? { cached: true } : {}),
      metadata: cleanMetadata(cached.metadata)
    };
  }

  private async resolveAndCache(
    dto: DownloadRequestDTO,
    context: DownloadContext | undefined,
    cacheKey: string
  ): Promise<DownloadResponseDTO> {
    const result = await this.processDownloadInner(dto, context);
    result.metadata = cleanMetadata(result.metadata);
    result.thumbnail = result.thumbnail ?? result.metadata.thumbnail;
    // A URL devolvida é assinada (?exp=&sig=): o cache guarda só o
    // nome do arquivo e cada resposta assina de novo, com validade
    // fresca, em vez de reaproveitar uma assinatura envelhecida.
    const filename = result.downloadUrl?.split('/storage/')[1]?.split('?')[0];
    if (result.success && filename && result.mediaType && result.metadata) {
      const imageFilenames = result.images
        ?.map(image => image.split('/storage/')[1]?.split('?')[0])
        .filter((name): name is string => Boolean(name));
      resolvedDownloadCache.set(cacheKey, {
        filename,
        mediaType: result.mediaType,
        thumbnail: result.thumbnail,
        metadata: { title: result.metadata.title ?? undefined, duration: result.metadata.duration ?? undefined, author: result.metadata.author ?? undefined, thumbnail: result.metadata.thumbnail ?? undefined },
        imageFilenames: imageFilenames?.length ? imageFilenames : undefined
      });
    }
    return result;
  }

  private async processDownloadInner(dto: DownloadRequestDTO, context?: DownloadContext): Promise<DownloadResponseDTO> {
    try {
      const baseUrl = (context?.baseUrl || process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');
      const { url, name, platform, type, quality } = dto;

      if (url) validateSafeUrl(url, { platform: platform as TrustedPlatform, fieldName: 'url' });

      let stored: StoredMedia;
      let metadata: MediaMetadata;

      if (type === 'video' || type === 'audio') {
        if (platform === 'youtube' && name?.trim()) {
          // Play usa a mesma função de busca do recurso de pesquisa:
          // mesma consulta e mesmo cache (buscar antes aquece o play
          // e o play aquece a busca), sem caminho duplicado que
          // esperava uma fonte falhar para tentar a outra — e
          // repetia a primeira dentro da segunda. Da lista, só o
          // vídeo escolhido segue para a extração; a resposta final
          // continua só com o arquivo e os dados necessários.
          const term = name.trim().slice(0, 500);
          const searchStartedAt = Date.now();
          // O play usa o primeiro vídeo da lista: pedir poucos não
          // muda a coleta (a primeira página inteira aquece o
          // cache) e não faz o play esperar completar limite que
          // ele não vai usar.
          const search: any = await devWorldBRService.ytSearch(term, 5);
          const entries = Array.isArray(search.data) ? search.data : Array.isArray(search.results) ? search.results : [];
          const item = entries.find((entry: any) => entry?.tipo !== 'live' && (entry?.link || entry?.url));
          const rawVideoUrl = item?.link || item?.url;
          if (!rawVideoUrl) throw new WarningError('Não foi possível encontrar o vídeo para o nome informado.', 404);
          // Resultado de busca é dado externo: só entra no extrator se
          // for mesmo um endereço da plataforma esperada.
          const videoUrl = validateSafeUrl(String(rawVideoUrl), { platform: 'youtube', fieldName: 'url' });

          const mediaType: MediaType = type === 'audio' ? 'audio' : 'video';
          const title = item?.titulo || item?.title || name.trim();
          const thumbnail = item?.imagen || item?.thumbnail;
          const author = item?.autor?.nome || item?.canal || item?.author || 'YouTube';
          const duration = this.parseDuration(item?.duracao) || Number(item?.segundos) || 0;

          return this.downloadYouTube(videoUrl, mediaType, baseUrl, { title, duration, author, thumbnail }, mediaType === 'audio', context?.signal, 'play', Date.now() - searchStartedAt, quality);
        }

        if (platform === 'youtube' && url) {
          const mediaType: MediaType = type === 'audio' ? 'audio' : 'video';
          // Link direto de áudio usa o mesmo caminho rápido do play
          // (clientes em sequência, falha rápida): o caminho antigo
          // empilhava tentativas longas e devolvia 502 genérico
          // depois de mais de um minuto.
          return this.downloadYouTube(url, mediaType, baseUrl, {}, mediaType === 'audio', context?.signal, 'link', 0, quality);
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
            downloadUrl: storageService.signedUrl(baseUrl, stored.filename),
            thumbnail: metadata.thumbnail,
            metadata: {
              // Sem título real, fica vazio e a limpeza de
              // metadados devolve null; nada de título genérico.
              title: metadata.title,
              duration: metadata.duration || 0,
              author: metadata.author,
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
          return this.downloadSoundCloudAudio(url || '', baseUrl, context?.signal);
        }

        const pinterestMedia = platform === 'pinterest'
          ? await this.resolvePinterestWithFallback(url || '', type)
          : undefined;
        if (platform === 'pinterest' && !pinterestMedia) {
          throw new WarningError('Não foi possível obter a mídia do Pinterest agora. Tente novamente ou use outro link público.', 502);
        }
        const resolved = pinterestMedia ?? await this.resolveWithDevWorld(url || '', type, platform);
        // Lista de reprodução (HLS) não é o arquivo: baixa e monta o
        // MP4 antes de entregar, nunca entrega a lista como vídeo.
        const storedMedia = resolved.protocol === 'm3u8'
          ? await this.remuxHlsToMp4(resolved.directUrl)
          : platform === 'youtube'
            ? await storageService.registerRemote(resolved.directUrl, resolved.mediaType, resolved.suggestedExt || (resolved.mediaType === 'audio' ? 'mp3' : 'mp4'))
            : await storageService.registerRemote(resolved.directUrl, resolved.mediaType, resolved.suggestedExt);
        return {
          success: true,
          message: this.successMessage(resolved.mediaType),
          mediaType: resolved.mediaType,
          downloadUrl: storageService.signedUrl(baseUrl, storedMedia.filename),
          thumbnail: resolved.metadata.thumbnail,
          metadata: {
            title: resolved.metadata.title || `${platform} Media`,
            duration: resolved.metadata.duration || 0,
            author: resolved.metadata.author || platform,
            thumbnail: resolved.metadata.thumbnail
          }
        };
      } else {
        // Foto e álbum do Instagram são tipos distintos: carrossel
        // pedido como imagem (e foto única pedida como álbum) é erro
        // simples de tipo incompatível, não entrega trocada.
        if (platform === 'instagram' && (type === 'image' || type === 'album')) {
          return this.downloadInstagramAlbum(url || '', baseUrl, type);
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

        // Álbum/carrossel: todas as imagens na ordem, downloadUrl na
        // primeira (mesmo contrato do álbum do Instagram).
        if (resolved.imageUrls && resolved.imageUrls.length > 1) {
          const storedImages = await Promise.all(
            resolved.imageUrls.slice(0, 20).map(imageUrl => storageService.registerRemote(imageUrl, 'image', 'jpg'))
          );
          const images = storedImages.map(item => storageService.signedUrl(baseUrl, item.filename));
          return {
            success: true,
            message: 'álbum baixado com sucesso!',
            mediaType: 'image',
            downloadUrl: images[0],
            images,
            total: images.length,
            thumbnail: resolved.metadata.thumbnail,
            metadata: {
              title: resolved.metadata.title || `${platform} Media`,
              duration: 0,
              author: resolved.metadata.author || platform,
              thumbnail: resolved.metadata.thumbnail
            }
          };
        }

        if (resolved.convertToGif) {
          // A animação veio como vídeo curto: baixa e converte para
          // GIF animado de verdade antes de entregar.
          stored = await this.convertVideoToGif(resolved.directUrl);
        } else {
          // Imagens e GIFs usam o mesmo modelo de entrega por referência
          // dos vídeos e áudios: o arquivo é buscado na origem a cada
          // acesso a /storage/, em vez de persistido na requisição.
          stored = await storageService.registerRemote(resolved.directUrl, resolved.mediaType, resolved.suggestedExt);
        }
        metadata = resolved.metadata;
      }

      return {
        success: true,
        message: this.successMessage(stored.mediaType),
        mediaType: stored.mediaType,
        downloadUrl: storageService.signedUrl(baseUrl, stored.filename),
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
      throw new DangerError('Não foi possível obter esta mídia agora. Tente novamente ou use outro link público.', 500);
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
      throw new DangerError('Não foi possível obter esta mídia agora. Tente novamente ou use outro link público.', 500);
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
    mp3Only = false,
    signal?: AbortSignal,
    source: YouTubeDownloadSource = 'link',
    elapsedMs = 0,
    quality?: string
  ): Promise<DownloadResponseDTO> {
    const isJob = Boolean(signal);
    // Orçamento total bem menor que o antigo empilhamento de
    // tentativas (73-82s medidos): origem recusando falha rápido e
    // honesto, com a causa do recurso — recusa não aponta trabalho
    // (repetiria o mesmo caminho); só o prazo fora do trabalho
    // aponta, porque lá o teto é maior. No trabalho, o teto é
    // maior, mas ainda finito e com folga sob o teto da fila —
    // nenhum slot fica preso por minutos e a mensagem do recurso
    // vence o genérico da fila. O prazo total inclui o que já foi
    // gasto (a busca do play): sem isso, busca lenta + download
    // somavam além do teto.
    const totalBudgetMs = youtubeDownloadBudgetMs(isJob, mediaType, elapsedMs);
    const mirrorReserveMs = isJob ? 25_000 : 15_000;
    // Teto próprio da alternativa de rede na prévia: quando a
    // origem falha rápido, ela não herda o orçamento inteiro e
    // pendura a resposta (medido: 33s só na alternativa do play
    // vídeo). No trabalho o teto é o orçamento real dele (sob o
    // teto da fila): cortar a alternativa em 40/55s desperdiçava
    // o prazo que o trabalho existe para ter, e a rota principal
    // lenta mais o espelho em série não cabiam nele.
    const alternativeCapMs = isJob
      ? (mediaType === 'audio' ? 55_000 : 75_000)
      : (mediaType === 'audio' ? 36_000 : 42_000);
    const alternativeBudgetMs = () => Math.min(remainingMs(), alternativeCapMs);
    const startedAt = Date.now();
    const controller = new AbortController();
    let budgetTimedOut = false;
    const budgetTimer = setTimeout(() => {
      budgetTimedOut = true;
      controller.abort();
    }, totalBudgetMs);
    budgetTimer.unref?.();
    const onExternalAbort = () => controller.abort();
    if (signal?.aborted) controller.abort();
    else signal?.addEventListener('abort', onExternalAbort, { once: true });
    const remainingMs = () => totalBudgetMs - (Date.now() - startedAt);
    const timeoutError = () => new WarningError(
      youtubeFailureMessage(source, mediaType, isJob, 'timeout'),
      504
    );

    try {
      if (!youtubeOriginCircuit.allow()) {
        // Origem recusando este servidor: pula direto para a
        // alternativa curta em vez de repetir a recusa.
        return await this.downloadYouTubeViaAlternative(
          videoUrl, mediaType, baseUrl, fallbackMeta, controller.signal, alternativeBudgetMs(), isJob, source, () => budgetTimedOut, quality
        ).catch(error => {
          if (signal?.aborted) throw error;
          if (budgetTimedOut) throw timeoutError();
          throw error;
        });
      }
      const primaryBudgetMs = Math.max(8_000, remainingMs() - mirrorReserveMs);
      try {
        const tmpBase = join(getTempDir(), `youtube-${randomUUID()}`);
        let result: DownloadResponseDTO;
        if (mediaType === 'audio' && (mp3Only || quality)) {
          // Bitrate pedido exige recodificar para MP3 naquele bitrate:
          // o caminho sem reconversão entregaria outro arquivo.
          const [produced, oembedMeta] = await Promise.all([
            ytDlpService.downloadAudioMp3(videoUrl, tmpBase, {
              signal: controller.signal,
              deadlineMs: primaryBudgetMs,
              audioBitrateKbps: quality ? Number(quality) : undefined
            }),
            fallbackMeta.title ? Promise.resolve<MediaMetadata>({}) : this.fetchYouTubeOembed(videoUrl)
          ]);
          const stored = await storageService.registerLocalFile(produced, 'audio', 'mp3');
          result = await this.audioResponse(baseUrl, stored, this.mergeMeta(oembedMeta, fallbackMeta));
        } else if (mediaType === 'audio') {
          const [produced, oembedMeta] = await Promise.all([
            ytDlpService.downloadAudioBest(videoUrl, tmpBase, { signal: controller.signal, deadlineMs: primaryBudgetMs }),
            fallbackMeta.title ? Promise.resolve<MediaMetadata>({}) : this.fetchYouTubeOembed(videoUrl)
          ]);
          const stored = await storageService.registerLocalFile(produced.path, 'audio', produced.extension);
          result = await this.audioResponse(baseUrl, stored, this.mergeMeta(oembedMeta, fallbackMeta));
        } else {
          const [produced, oembedMeta] = await Promise.all([
            ytDlpService.downloadVideoWithAudio(videoUrl, tmpBase, {
              signal: controller.signal,
              deadlineMs: primaryBudgetMs,
              maxHeight: quality ? Number(quality) : undefined
            }),
            fallbackMeta.title ? Promise.resolve<MediaMetadata>({}) : this.fetchYouTubeOembed(videoUrl)
          ]);
          let meta = this.mergeMeta(oembedMeta, fallbackMeta);
          const stored = await storageService.registerLocalFile(produced, 'video', 'mp4');
          if (!meta.duration) meta = { ...meta, duration: await this.probeStoredDuration(stored) };
          result = {
            success: true,
            message: this.successMessage('video'),
            mediaType: 'video',
            downloadUrl: storageService.signedUrl(baseUrl, stored.filename),
            thumbnail: meta.thumbnail,
            metadata: {
              title: meta.title || 'YouTube Video',
              duration: meta.duration || 0,
              author: meta.author || 'YouTube',
              thumbnail: meta.thumbnail
            }
          };
        }
        youtubeOriginCircuit.recordSuccess();
        return result;
      } catch (error) {
        if (signal?.aborted) {
          youtubeOriginCircuit.releaseProbe();
          throw error;
        }
        const kind = (error as { failureKind?: string } | null)?.failureKind;
        if (kind === 'definitive') {
          youtubeOriginCircuit.releaseProbe();
          throw new WarningError(youtubeFailureMessage(source, mediaType, isJob, 'unavailable'), 502);
        }
        // Prazo estourado também é falha da origem (pendurada):
        // não registrar deixava a prova do disjuntor presa e cada
        // pedido seguinte repetia a espera inteira.
        youtubeOriginCircuit.recordFailure();
        Logger.warning(
          `Download local de ${mediaType} falhou (${error instanceof Error ? error.message.slice(0, 160) : 'erro desconhecido'}); usando alternativa.`,
          'YouTubeDownloader'
        );
        if (budgetTimedOut || remainingMs() < 5_000) throw timeoutError();
        return await this.downloadYouTubeViaAlternative(
          videoUrl, mediaType, baseUrl, fallbackMeta, controller.signal, alternativeBudgetMs(), isJob, source, () => budgetTimedOut, quality
        ).catch(mirrorError => {
          if (signal?.aborted) throw mirrorError;
          if (budgetTimedOut) throw timeoutError();
          throw mirrorError;
        });
      }
    } finally {
      clearTimeout(budgetTimer);
      signal?.removeEventListener('abort', onExternalAbort);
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
      const data = await readJsonWithLimit(response, 256 * 1024) as Record<string, unknown>;
      return {
        title: typeof data.title === 'string' ? data.title : undefined,
        author: typeof data.author_name === 'string' ? data.author_name : undefined,
        thumbnail: typeof data.thumbnail_url === 'string' ? data.thumbnail_url : undefined
      };
    } catch {
      return {};
    }
  }

  /** Duração real do arquivo baixado (metadado de consulta nem sempre traz). */
  private async probeStoredDuration(stored: StoredMedia): Promise<number | undefined> {
    const seconds = await this.probeFileDuration(stored.path);
    return seconds === undefined ? undefined : Math.round(seconds);
  }

  /** Duração real de um arquivo local, em segundos (sem arredondar). */
  private async probeFileDuration(filePath: string): Promise<number | undefined> {
    const ffprobe = Bun.which('ffprobe');
    if (!ffprobe) return undefined;
    try {
      const proc = Bun.spawn(
        [ffprobe, '-v', 'error', '-protocol_whitelist', 'file', '-show_entries', 'format=duration', '-of', 'csv=p=0', filePath],
        { stdout: 'pipe', stderr: 'ignore', env: childProcessEnv() }
      );
      const timeout = setTimeout(() => proc.kill(), 10_000);
      timeout.unref?.();
      const output = await new Response(proc.stdout).text();
      await proc.exited;
      clearTimeout(timeout);
      const seconds = Number.parseFloat(output.trim());
      return Number.isFinite(seconds) && seconds > 0 ? seconds : undefined;
    } catch {
      return undefined;
    }
  }

  /** Resposta padrão de áudio a partir do arquivo já armazenado. */
  private async audioResponse(baseUrl: string, stored: StoredMedia, meta: MediaMetadata): Promise<DownloadResponseDTO> {
    if (!meta.duration) meta = { ...meta, duration: await this.probeStoredDuration(stored) };
    return {
      success: true,
      message: this.successMessage('audio'),
      mediaType: 'audio',
      downloadUrl: storageService.signedUrl(baseUrl, stored.filename),
      thumbnail: meta.thumbnail,
      metadata: {
        title: meta.title || 'YouTube Audio',
        duration: meta.duration || 0,
        author: meta.author || 'YouTube',
        thumbnail: meta.thumbnail
      }
    };
  }

  /**
   * Alternativa de rede quando a origem recusa este servidor:
   * primeiro a instância própria de resolução, quando configurada
   * (saída de rede dela, não a daqui — é a opção que pode garantir
   * sucesso, e só entra por configuração do usuário), depois o
   * espelho público. Tudo dentro do teto da alternativa: estourado
   * o prazo, falha com a causa, sem pendurar.
   */
  private async downloadYouTubeViaAlternative(
    videoUrl: string,
    mediaType: 'video' | 'audio',
    baseUrl: string,
    fallbackMeta: MediaMetadata,
    signal: AbortSignal,
    budgetMs: number,
    isJob: boolean,
    source: YouTubeDownloadSource,
    isBudgetAbort: () => boolean,
    quality?: string
  ): Promise<DownloadResponseDTO> {
    const deadline = Date.now() + Math.max(3_000, budgetMs);
    const remaining = () => deadline - Date.now();
    // Rota do provedor já contratado primeiro: a saída de rede é
    // dele, não a deste servidor recusado pela origem. Sem instância
    // própria configurada, o espelho público entra em corrida com
    // atraso: se a rota principal demorar mais de 8s (ou falhar), o
    // espelho começa com orçamento de verdade, em vez de só herdar
    // o que sobrou depois do prazo dela — em série, as duas saídas
    // não cabiam no orçamento hospedado. Quem entrega cancela a
    // outra; se as duas falharem, vale o erro do espelho, como
    // antes.
    if (
      devWorldBRService.hasProviderKey()
      && !cobaltService.isConfigured()
      && remaining() >= 8_000
    ) {
      return hedgedDownload(
        async branchSignal => {
          const provided = await this.downloadYouTubeViaProvider(
            videoUrl, mediaType, baseUrl, fallbackMeta, branchSignal,
            Math.min(remaining(), 40_000), quality
          ).catch(error => {
            if (!branchSignal.aborted) {
              Logger.warning(
                `Rota alternativa principal não entregou ${mediaType} (${error instanceof Error ? error.message.slice(0, 120) : 'erro desconhecido'}).`,
                'YouTubeDownloader'
              );
            }
            throw error;
          });
          if (!provided) {
            throw new WarningError(youtubeFailureMessage(source, mediaType, isJob, 'refused'), 502);
          }
          return provided;
        },
        branchSignal => {
          if (remaining() < 5_000) {
            throw new WarningError(youtubeFailureMessage(source, mediaType, isJob, 'timeout'), 504);
          }
          return this.downloadYouTubeViaMirror(
            videoUrl, mediaType, baseUrl, fallbackMeta, branchSignal,
            remaining(), isJob, source, isBudgetAbort, quality
          );
        },
        8_000,
        signal
      );
    }
    if (devWorldBRService.hasProviderKey() && remaining() >= 8_000) {
      // A rota contratada é a primeira alternativa e recebe o
      // orçamento dela de verdade (até 40s): reservar 12s para o
      // espelho deixava a rota com 13–20s incluindo download e
      // preparo, e ela estourava o prazo hospedada mesmo entregando
      // local. Se ela falhar rápido (chave recusada, recusa, limite)
      // ou travar sem entregar bytes, o restante inteiro ainda vai
      // para as outras alternativas.
      const providerBudgetMs = Math.min(remaining(), 40_000);
      const provided = await this.downloadYouTubeViaProvider(
        videoUrl, mediaType, baseUrl, fallbackMeta, signal, providerBudgetMs, quality
      ).catch(error => {
        if (signal.aborted) throw error;
        Logger.warning(
          `Rota alternativa principal não entregou ${mediaType} (${error instanceof Error ? error.message.slice(0, 120) : 'erro desconhecido'}); tentando as outras.`,
          'YouTubeDownloader'
        );
        return null;
      });
      if (provided) return provided;
    }
    if (cobaltService.isConfigured() && remaining() >= 8_000) {
      // A instância própria não herda o orçamento inteiro: túnel
      // lento ou vazio (200 sem bytes) consumia tudo e o espelho,
      // que entregaria, ficava sem tempo. Com folga, reserva-se o
      // mínimo para o espelho tentar de verdade.
      const ownBudgetMs = remaining() >= 20_000
        ? Math.min(remaining() - 12_000, Math.max(8_000, Math.floor(remaining() * 0.6)))
        : remaining();
      const own = await this.downloadYouTubeViaOwnInstance(
        videoUrl, mediaType, baseUrl, fallbackMeta, signal, ownBudgetMs, quality
      ).catch(error => {
        if (signal.aborted) throw error;
        Logger.warning(
          `Instância própria não entregou ${mediaType} (${error instanceof Error ? error.message.slice(0, 120) : 'erro desconhecido'}); tentando a outra alternativa.`,
          'YouTubeDownloader'
        );
        return null;
      });
      if (own) return own;
    }
    if (remaining() < 5_000) {
      throw new WarningError(youtubeFailureMessage(source, mediaType, isJob, 'timeout'), 504);
    }
    return this.downloadYouTubeViaMirror(
      videoUrl, mediaType, baseUrl, fallbackMeta, signal, remaining(), isJob, source, isBudgetAbort, quality
    );
  }

  /**
   * Download pela rota do provedor contratado, com o arquivo
   * conferido antes de entregar: duração real maior que zero e,
   * no vídeo, imagem e som presentes. O arquivo é entregue como
   * veio quando já está no formato e na qualidade pedidos;
   * recodificar sempre (áudio para 192k, vídeo para 720 mesmo sem
   * quality pedido) estourava o prazo no servidor hospedado, de
   * CPU compartilhada, mesmo com o download já concluído — local,
   * com CPU livre, entregava. Só há conversão quando o formato não
   * serve ou a qualidade pedida exige reduzir.
   */
  private async downloadYouTubeViaProvider(
    videoUrl: string,
    mediaType: 'video' | 'audio',
    baseUrl: string,
    fallbackMeta: MediaMetadata,
    signal: AbortSignal,
    budgetMs: number,
    quality?: string
  ): Promise<DownloadResponseDTO | null> {
    if (!providerMediaCircuit.allow()) {
      Logger.warning(
        `Rota alternativa principal de mídia pulada para ${mediaType}: causa=disjuntor_aberto.`,
        'YouTubeDownloader'
      );
      return null;
    }
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), Math.max(3_000, budgetMs));
    timer.unref?.();
    const tag = randomUUID();
    const inputPath = join(getTempDir(), `yt-provider-${tag}.${mediaType === 'audio' ? 'mp3' : 'mp4'}`);
    const outputPath = join(getTempDir(), `yt-provider-${tag}-out.${mediaType === 'audio' ? 'mp3' : 'mp4'}`);
    let downloaded = false;
    try {
      await devWorldBRService.downloadYoutubeMediaToFile(videoUrl, mediaType, inputPath, {
        signal: controller.signal,
        timeoutMs: Math.max(3_000, budgetMs),
        maxBytes: 200 * 1024 * 1024
      });
      downloaded = true;
      const probe = await probeMediaFile(inputPath);
      if (!probe || !probe.durationSeconds) {
        throw new WarningError('Não foi possível obter esta mídia agora.', 502);
      }
      let finalPath = inputPath;
      if (mediaType === 'audio') {
        if (!probe.hasAudio) throw new WarningError('Não foi possível obter esta mídia agora.', 502);
        if (!audioAlreadyMp3(probe, quality)) {
          await this.runFfmpeg(
            ['-i', inputPath, '-vn', '-c:a', 'libmp3lame', '-b:a', `${quality ?? '192'}k`, '-compression_level', '9', outputPath],
            60_000,
            controller.signal
          );
          finalPath = outputPath;
        }
      } else {
        if (!probe.hasVideo || !probe.hasAudio || !probe.height) {
          throw new WarningError('Não foi possível obter esta mídia agora.', 502);
        }
        if (!videoAlreadyWithinCeiling(probe, quality)) {
          const ceiling = Number(quality);
          await this.runFfmpeg(
            ['-i', inputPath, '-vf', `scale=-2:${ceiling}`, '-preset', 'veryfast', '-c:a', 'copy', '-movflags', '+faststart', outputPath],
            120_000,
            controller.signal
          );
          finalPath = outputPath;
        }
      }
      if (!statSync(finalPath).size) throw new WarningError('Não foi possível obter esta mídia agora.', 502);
      const stored = await storageService.registerLocalFile(
        finalPath,
        mediaType,
        mediaType === 'audio' ? 'mp3' : 'mp4'
      );
      providerMediaCircuit.recordSuccess();
      const meta = fallbackMeta.title
        ? fallbackMeta
        : this.mergeMeta(await this.fetchYouTubeOembed(videoUrl), fallbackMeta);
      if (mediaType === 'audio') {
        return this.audioResponse(baseUrl, stored, { ...meta, duration: meta.duration || Math.round(probe.durationSeconds) });
      }
      return {
        success: true,
        message: this.successMessage('video'),
        mediaType: 'video',
        downloadUrl: storageService.signedUrl(baseUrl, stored.filename),
        thumbnail: meta.thumbnail,
        metadata: {
          title: meta.title || 'YouTube Video',
          duration: meta.duration || Math.round(probe.durationSeconds),
          author: meta.author || 'YouTube',
          thumbnail: meta.thumbnail
        }
      };
    } catch (error) {
      if (signal.aborted) {
        providerMediaCircuit.releaseProbe();
        throw error;
      }
      // Só falha da rota fecha o disjuntor: arquivo baixado que não
      // passou na conferência, conversão ou armazenamento são
      // problema local ou deste conteúdo, não da rota — contar
      // esses casos fechava a rota para os pedidos seguintes.
      if (!downloaded && isProviderRouteFailure(error)) {
        providerMediaCircuit.recordFailure();
      } else {
        providerMediaCircuit.releaseProbe();
      }
      throw error;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      this.removeQuietly(inputPath);
      this.removeQuietly(outputPath);
    }
  }

  /**
   * Download pela instância própria configurada: resolve lá e baixa
   * o arquivo agora (entrega por referência expiraria com o túnel),
   * conferindo que o arquivo veio íntegro antes de entregar. A
   * qualidade pedida vai junto, mapeada para os valores que a
   * instância aceita — sem isso ela fixava 720/128k e o contrato
   * de qualidade era ignorado justo no caminho que pode garantir
   * sucesso.
   */
  private async downloadYouTubeViaOwnInstance(
    videoUrl: string,
    mediaType: 'video' | 'audio',
    baseUrl: string,
    fallbackMeta: MediaMetadata,
    signal: AbortSignal,
    budgetMs: number,
    quality?: string
  ): Promise<DownloadResponseDTO | null> {
    if (!ownInstanceCircuit.allow()) return null;
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), Math.max(3_000, budgetMs));
    timer.unref?.();
    const extension = mediaType === 'audio' ? 'mp3' : 'mp4';
    const filePath = join(getTempDir(), `yt-own-${randomUUID()}.${extension}`);
    try {
      const result = await cobaltService.resolve(videoUrl, {
        downloadMode: mediaType === 'audio' ? 'audio' : 'auto',
        audioFormat: 'mp3',
        audioBitrate: ownInstanceAudioBitrate(mediaType === 'audio' ? quality : undefined),
        videoQuality: ownInstanceVideoQuality(mediaType === 'video' ? quality : undefined),
        timeoutMs: Math.min(10_000, budgetMs),
        signal: controller.signal
      });
      const directUrl = result.status === 'picker'
        ? (mediaType === 'audio'
          ? result.picker.find(item => item.type === 'audio')?.url
          : cobaltService.pickItem(result.picker, 'video')?.url)
        : result.url;
      if (!directUrl) throw new WarningError('Não foi possível obter esta mídia agora.', 502);
      await this.downloadToTemp(directUrl, filePath, 200 * 1024 * 1024, Math.max(3_000, budgetMs), controller.signal, { trustedOwnInstance: true });
      if (!statSync(filePath).size) throw new WarningError('Não foi possível obter esta mídia agora.', 502);
      const stored = await storageService.registerLocalFile(filePath, mediaType, extension);
      ownInstanceCircuit.recordSuccess();
      const meta = fallbackMeta.title
        ? fallbackMeta
        : this.mergeMeta(await this.fetchYouTubeOembed(videoUrl), fallbackMeta);
      if (mediaType === 'audio') return this.audioResponse(baseUrl, stored, meta);
      const duration = meta.duration || await this.probeStoredDuration(stored);
      return {
        success: true,
        message: this.successMessage('video'),
        mediaType: 'video',
        downloadUrl: storageService.signedUrl(baseUrl, stored.filename),
        thumbnail: meta.thumbnail,
        metadata: {
          title: meta.title || 'YouTube Video',
          duration: duration || 0,
          author: meta.author || 'YouTube',
          thumbnail: meta.thumbnail
        }
      };
    } catch (error) {
      this.removeQuietly(filePath);
      if (signal.aborted) {
        ownInstanceCircuit.releaseProbe();
        throw error;
      }
      ownInstanceCircuit.recordFailure();
      throw error;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    }
  }

  private async downloadYouTubeViaMirror(
    videoUrl: string,
    mediaType: 'video' | 'audio',
    baseUrl: string,
    fallbackMeta: MediaMetadata,
    signal: AbortSignal,
    budgetMs: number,
    isJob: boolean,
    source: YouTubeDownloadSource = 'link',
    isBudgetAbort: () => boolean = () => false,
    quality?: string
  ): Promise<DownloadResponseDTO> {
    if (!youtubeMirrorCircuit.allow()) {
      // Origem e alternativa recusando: a causa é a recusa, dita
      // direto — sem sugerir trabalho que repetiria o mesmo caminho.
      throw new WarningError(youtubeFailureMessage(source, mediaType, isJob, 'refused'), 502);
    }
    // Orçamento curto com cancelamento real do trabalho interno:
    // estourado o prazo, downloads e conversão são abortados de
    // verdade, sem vazar CPU/memória em segundo plano.
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
    let mirrorTimedOut = false;
    const timer = setTimeout(() => {
      mirrorTimedOut = true;
      controller.abort();
    }, Math.max(3_000, budgetMs));
    timer.unref?.();
    const startedAt = Date.now();
    const elapsed = () => `${Date.now() - startedAt}ms`;
    try {
      // Tentativas do espelho enquanto houver orçamento: proxificado,
      // direto e proxificado de novo. O proxificado recusa alguns
      // vídeos (403) que o direto entrega, e vice-versa; conexão
      // derrubada no meio do download (medido: reset aos ~20s de um
      // vídeo em trabalho) é transitória e a via proxificada fresca
      // entrega. Prazo estourado ou cancelamento não repetem.
      let result: DownloadResponseDTO | undefined;
      let lastError: unknown;
      for (const proxied of [true, false, true]) {
        try {
          result = await this.downloadYouTubeViaMirrorInner(
            videoUrl, mediaType, baseUrl, fallbackMeta, elapsed, controller.signal, quality, proxied
          );
          break;
        } catch (error) {
          lastError = error;
          const videoId = this.extractYouTubeVideoId(videoUrl);
          const minLeftMs = mediaType === 'video' ? 15_000 : 10_000;
          if (
            signal.aborted || mirrorTimedOut || !videoId
            || Date.now() - startedAt > budgetMs - minLeftMs
          ) break;
          Logger.warning(
            `Alternativa não entregou (${error instanceof Error ? error.message.slice(0, 100) : 'erro desconhecido'}); resolvendo de novo.`,
            'YouTubeDownloader'
          );
          clearMirrorStreamsCache(videoId);
        }
      }
      if (!result) throw lastError;
      youtubeMirrorCircuit.recordSuccess();
      return result;
    } catch (error) {
      if (signal.aborted && !isBudgetAbort()) {
        // Cancelamento de fora (usuário/fila): não é falha da
        // alternativa, mas a prova precisa ser liberada.
        youtubeMirrorCircuit.releaseProbe();
        throw error;
      }
      // Prazo estourado é orçamento deste pedido (prévia curta,
      // música longa), não recusa do espelho: contar como falha
      // fechava o espelho para o trabalho seguinte, que tinha
      // prazo para entregar. Espelho pendurado de verdade cai no
      // prazo de resolução e no de fluxo parado do download.
      if (mirrorTimedOut || isBudgetAbort()) youtubeMirrorCircuit.releaseProbe();
      else youtubeMirrorCircuit.recordFailure();
      if (mirrorTimedOut || isBudgetAbort()) {
        throw new WarningError(youtubeFailureMessage(source, mediaType, isJob, 'timeout'), 504);
      }
      if (error instanceof WarningError || error instanceof DangerError) {
        // Limite/tipo confirmado mantém a mensagem própria; o resto
        // é a recusa da origem com a alternativa também sem entregar,
        // ou o prazo da alternativa — nunca o genérico.
        if (error.statusCode < 500) throw error;
        throw new WarningError(
          youtubeFailureMessage(source, mediaType, isJob, mirrorTimedOut || isBudgetAbort() ? 'timeout' : 'refused'),
          mirrorTimedOut || isBudgetAbort() ? 504 : 502
        );
      }
      // Erro de rede cru (conexão derrubada etc.) nunca vai para o
      // usuário: a causa fica no log e a resposta é a recusa do
      // recurso.
      Logger.warning(
        `Alternativa falhou com erro de rede (${error instanceof Error ? error.name : 'desconhecido'}).`,
        'YouTubeDownloader'
      );
      throw new WarningError(youtubeFailureMessage(source, mediaType, isJob, 'refused'), 502);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    }
  }

  private async downloadYouTubeViaMirrorInner(
    videoUrl: string,
    mediaType: 'video' | 'audio',
    baseUrl: string,
    fallbackMeta: MediaMetadata,
    elapsed: () => string,
    signal: AbortSignal,
    quality?: string,
    proxied = true
  ): Promise<DownloadResponseDTO> {
    const videoId = this.extractYouTubeVideoId(videoUrl);
    if (!videoId) {
      throw new WarningError('Não foi possível obter esta mídia agora.', 502);
    }
    const streams = await invidiousService.getStreams(videoId, signal, {
      audioOnly: mediaType === 'audio',
      maxHeight: mediaType === 'video' ? Number(quality ?? '720') : undefined,
      proxied
    });
    Logger.info(`Alternativa resolveu os fluxos em ${elapsed()}.`, 'YouTubeDownloader');
    const meta = this.mergeMeta(fallbackMeta, {
      title: streams.title,
      duration: streams.duration,
      author: streams.author,
      thumbnail: streams.thumbnail
    });
    const tag = `${randomUUID()}`;

    if (mediaType === 'audio') {
      const inputPath = join(getTempDir(), `yt-mirror-${tag}.m4a`);
      const outputPath = join(getTempDir(), `yt-mirror-${tag}.mp3`);
      try {
        // Prazos internos folgados: quem manda é o orçamento da
        // alternativa (sinal), não um teto fixo menor que ele — o
        // download pelo espelho é lento (~300KB/s medido) e o teto
        // fixo cortava o trabalho que ainda tinha prazo.
        await this.downloadToTemp(streams.audioUrl, inputPath, 100 * 1024 * 1024, 90_000, signal);
        await this.runFfmpeg(['-i', inputPath, '-vn', '-c:a', 'libmp3lame', '-b:a', `${quality ?? '192'}k`, '-compression_level', '9', outputPath], 60_000, signal);
        const stored = await storageService.registerLocalFile(outputPath, 'audio', 'mp3');
        return {
          success: true,
          message: this.successMessage('audio'),
          mediaType: 'audio',
          downloadUrl: storageService.signedUrl(baseUrl, stored.filename),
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
        this.removeQuietly(outputPath);
      }
    }

    const videoPath = join(getTempDir(), `yt-mirror-${tag}.mp4`);
    const audioPath = join(getTempDir(), `yt-mirror-${tag}.m4a`);
    const outputPath = join(getTempDir(), `yt-mirror-${tag}-mux.mp4`);
    try {
      if (streams.combinedUrl) {
        // Progressivo único (vídeo+áudio): baixa uma vez e só
        // remonta com faststart, sem segundo fluxo.
        await this.downloadToTemp(streams.combinedUrl, videoPath, 100 * 1024 * 1024, 90_000, signal);
        await this.runFfmpeg(['-i', videoPath, '-c', 'copy', '-movflags', '+faststart', outputPath], 60_000, signal);
      } else {
        await Promise.all([
          this.downloadToTemp(streams.videoUrl, videoPath, 100 * 1024 * 1024, 90_000, signal),
          this.downloadToTemp(streams.audioUrl, audioPath, 100 * 1024 * 1024, 90_000, signal)
        ]);
        await this.runFfmpeg(['-i', videoPath, '-i', audioPath, '-c', 'copy', '-movflags', '+faststart', outputPath], 60_000, signal);
      }
      if (!statSync(outputPath).size) throw new WarningError('Não foi possível obter esta mídia agora.', 502);
      const stored = await storageService.registerLocalFile(outputPath, 'video', 'mp4');
      return {
        success: true,
        message: this.successMessage('video'),
        mediaType: 'video',
        downloadUrl: storageService.signedUrl(baseUrl, stored.filename),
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
      this.removeQuietly(outputPath);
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

  private async downloadToTemp(
    url: string,
    filePath: string,
    maxBytes: number,
    timeoutMs = 120_000,
    signal?: AbortSignal,
    options: { trustedOwnInstance?: boolean } = {}
  ): Promise<void> {
    let response: Response;
    // Túnel interno da instância própria (HTTP na mesma origem
    // configurada pelo operador): o fetch seguro bloquearia o host
    // interno, então baixa direto, sem redirect — redirect sairia
    // da origem confiável e voltaria a ser URL arbitrária. Os
    // limites de bytes e tempo abaixo valem igual.
    const ownInstanceTunnel = options.trustedOwnInstance === true
      && isAcceptedResolvedUrl(url)
      && url.startsWith('http://');
    try {
      response = ownInstanceTunnel
        ? await fetch(url, {
            headers: { Accept: '*/*' },
            redirect: 'error',
            signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs)
          })
        : await fetchSafeUrl(url, {
            headers: {
              'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
              Accept: '*/*'
            },
            signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs)
          });
    } catch (error) {
      if (signal?.aborted) throw error;
      // AbortSignal.timeout estoura como TimeoutError: é falha de origem
      // lenta, não erro interno — devolve 504 em vez de 500.
      if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
        throw new DangerError('O download da mídia excedeu o tempo limite.', 504);
      }
      throw new WarningError('Não foi possível baixar a mídia agora. Tente novamente em instantes.', 502);
    }
    if (!response.ok || !response.body) {
      throw new WarningError('Não foi possível baixar esta mídia agora. Tente novamente.', 502);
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
        // Fluxo parado por 12s é download morto, não lento: aborta
        // cedo e devolve o orçamento para outra saída, em vez de
        // segurar o pedido até o prazo inteiro.
        let stallTimer: ReturnType<typeof setTimeout> | undefined;
        const chunk = await Promise.race([
          reader.read(),
          new Promise<never>((_resolve, reject) => {
            stallTimer = setTimeout(
              () => reject(new DangerError('O download da mídia excedeu o tempo limite.', 504)),
              12_000
            );
            stallTimer.unref?.();
          })
        ]).finally(() => { if (stallTimer) clearTimeout(stallTimer); })
          .catch(async error => {
            await reader.cancel().catch(() => undefined);
            throw error;
          });
        const { done, value } = chunk;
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
      if (signal?.aborted) throw error;
      if (error instanceof WarningError || error instanceof DangerError) throw error;
      // O sinal de tempo também pode estourar no meio da leitura do corpo.
      if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
        throw new DangerError('O download da mídia excedeu o tempo limite.', 504);
      }
      throw new WarningError('Não foi possível baixar a mídia agora. Tente novamente em instantes.', 502);
    } finally {
      await new Promise<void>(resolveClose => stream.end(() => resolveClose()));
    }
  }

  private async runFfmpeg(args: string[], timeoutMs = 120_000, signal?: AbortSignal): Promise<void> {
    // Montagem/conversão de vídeo é o processo local mais pesado:
    // exclusivo no orçamento padrão (peso 2).
    return runHeavyWork(2, () => this.runFfmpegInternal(args, timeoutMs, signal));
  }

  private async runFfmpegInternal(args: string[], timeoutMs = 120_000, signal?: AbortSignal): Promise<void> {
    const ffmpeg = Bun.which('ffmpeg');
    if (!ffmpeg) throw new DangerError('Não foi possível preparar esta mídia agora. Tente novamente mais tarde.', 502);
    const remoteInput = args.some(arg => /^https:\/\//i.test(arg));
    const proc = Bun.spawn(lowPriorityArgv([ffmpeg, '-y', '-nostdin', '-hide_banner', '-loglevel', 'error',
      '-protocol_whitelist', remoteInput ? 'https,tcp,tls,crypto' : 'file', ...args]), {
      stdout: 'ignore',
      stderr: 'pipe',
      env: childProcessEnv()
    });
    let timedOut = false;
    const timeout = setTimeout(() => { timedOut = true; proc.kill(); }, timeoutMs);
    timeout.unref?.();
    const onAbort = () => { try { proc.kill(); } catch { /* já encerrado */ } };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    const stderr = await new Response(proc.stderr).text();
    const exitCode = await proc.exited;
    clearTimeout(timeout);
    signal?.removeEventListener('abort', onAbort);
    if (signal?.aborted) {
      const abortError = new Error('Operação cancelada.');
      abortError.name = 'AbortError';
      throw abortError;
    }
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
      downloadUrl: storageService.signedUrl(baseUrl, stored.filename),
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
      const tag = `${randomUUID()}`;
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
      const tmpPath = join(getTempDir(), `video-${randomUUID()}.mp4`);
      const produced = await ytDlpService.downloadVideoMuxed(sourceUrl, tmpPath);
      const stored = await storageService.registerLocalFile(produced, 'video', 'mp4');
      return this.videoResponse(baseUrl, stored, resolved.metadata);
    }

    return this.respondWithRemote(resolved, baseUrl);
  }

  /**
   * Converte o vídeo curto de uma animação em GIF animado (paleta
   * própria, 10 fps, largura máxima de 360 e até 20s: medido num
   * vídeo de 6,5s, 5,6 MB contra 12,9 MB em 480/12fps, com a mesma
   * leitura visual). O resultado é um .gif com vários quadros,
   * nunca a capa estática.
   */
  private async convertVideoToGif(videoUrl: string): Promise<StoredMedia> {
    const tag = `${randomUUID()}`;
    const inputPath = join(getTempDir(), `anim-${tag}.mp4`);
    const outputPath = join(getTempDir(), `anim-${tag}.gif`);
    const isHls = /\.m3u8(?:[?#]|$)/i.test(videoUrl);
    try {
      // Lista HLS não baixa como arquivo único: o extrator local monta
      // o MP4 primeiro (o conversor direto não honra o proxy do
      // ambiente e a conexão trava).
      if (isHls) {
        await ytDlpService.downloadHlsMp4(this.validatedMediaCdnUrl(videoUrl), inputPath);
      } else {
        await this.downloadToTemp(videoUrl, inputPath, 100 * 1024 * 1024, 60_000);
      }
      const input = inputPath;
      // Conversão mais barata: 8 fps, largura 320 e paleta de 64
      // cores sem dithering — leitura visual equivalente em tamanho
      // de figurinha, com bem menos CPU e arquivo menor. A contagem
      // de quadros antiga decodificava o GIF inteiro só para conferir.
      await this.runFfmpeg([
        '-threads', String(childThreadCount()),
        '-t', '20', '-i', input,
        '-vf', 'fps=8,scale=min(320\\,iw):-1:flags=lanczos,split[s0][s1];[s0]palettegen=max_colors=64:stats_mode=diff[p];[s1][p]paletteuse=dither=none',
        '-loop', '0', outputPath
      ], 60_000);
      return await storageService.registerLocalFile(outputPath, 'gif', 'gif');
    } finally {
      this.removeQuietly(inputPath);
    }
  }

  /**
   * Baixa uma lista de reprodução (HLS) e monta o MP4 com som, sem
   * recodificar. Só aceita a rede de mídia da própria publicação:
   * o conversor busca a URL direto, então o destino é restrito.
   */
  private async remuxHlsToMp4(hlsUrl: string): Promise<StoredMedia> {
    const tag = `${randomUUID()}`;
    const outputPath = join(getTempDir(), `hls-${tag}.mp4`);
    const safeUrl = this.validatedMediaCdnUrl(hlsUrl);
    try {
      await ytDlpService.downloadHlsMp4(safeUrl, outputPath);
    } catch {
      await this.runFfmpeg([
        '-i', safeUrl,
        '-c', 'copy', '-movflags', '+faststart', outputPath
      ], 90_000);
    }
    return storageService.registerLocalFile(outputPath, 'video', 'mp4');
  }

  /** URL https da rede de mídia conhecida, para o conversor buscar. */
  private validatedMediaCdnUrl(url: string): string {
    const parsed = new URL(validateSafeUrl(url));
    if (!/(?:^|\.)pinimg\.com$/i.test(parsed.hostname)) {
      throw new WarningError('Não foi possível obter a mídia desta publicação agora.', 502);
    }
    return parsed.toString();
  }

  private async videoResponse(baseUrl: string, stored: StoredMedia, metadata: MediaMetadata): Promise<DownloadResponseDTO> {
    if (!metadata.duration) metadata = { ...metadata, duration: await this.probeStoredDuration(stored) };
    return {
      success: true,
      message: this.successMessage('video'),
      mediaType: 'video',
      downloadUrl: storageService.signedUrl(baseUrl, stored.filename),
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
   * Foto única (type=image) e álbum/carrossel (type=album) do
   * Instagram, cada imagem hospedada em /storage/ e downloadUrl na
   * primeira. Tipo pedido diferente do que a publicação é responde
   * o erro simples de tipo incompatível (422). Título e autor são
   * os reais da publicação, buscados em paralelo com a resolução.
   */
  private async downloadInstagramAlbum(
    url: string,
    baseUrl: string,
    type: 'image' | 'album'
  ): Promise<DownloadResponseDTO> {
    // Link de reel/vídeo não é foto nem álbum: erro direto de tipo.
    if (isInstagramVideoUrl(url)) throw mediaTypeMismatch('video');
    let imageUrls: string[] = [];
    let metadata: MediaMetadata = { duration: 0 };
    const postMetadata = instagramPhotoService.getPostMetadata(url).catch(() => ({} as MediaMetadata));

    if (cobaltService.isConfigured()) {
      try {
        const result = await cobaltService.resolve(url, { downloadMode: 'auto' });
        if (result.status === 'picker') {
          imageUrls = result.picker
            .filter(item => item.type === 'photo' || item.type === 'gif')
            .map(item => item.url);
          if (imageUrls.length === 0) throw mediaTypeMismatch('video');
          if (type === 'image' && result.picker.length > 1) throw mediaTypeMismatch('album');
          if (type === 'album' && result.picker.length === 1) throw mediaTypeMismatch('image');
          metadata.thumbnail = result.picker.find(item => item.thumb)?.thumb;
        } else if (result.status === 'redirect' || result.status === 'tunnel') {
          if (/\.mp4(?:[?#]|$)/i.test(result.filename || result.url)) throw mediaTypeMismatch('video');
          if (type === 'album') throw mediaTypeMismatch('image');
          imageUrls = [result.url];
        }
      } catch (error) {
        if (isMediaTypeMismatch(error)) throw error;
        Logger.warning('Resolução externa do álbum falhou; usando extrator local.', 'InstagramDownloader');
      }
    }

    if (imageUrls.length === 0) {
      const shortcode = url.match(/instagram\.com\/(?:[A-Za-z0-9._]+\/)?(?:p|reel|reels|tv)\/([A-Za-z0-9_-]{1,30})/i)?.[1];
      // Detecção de álbum e foto única em paralelo: antes a foto só
      // começava depois da extração do álbum terminar, mesmo quando
      // a publicação tinha uma imagem só (o caso comum).
      const [codes, single] = await Promise.all([
        shortcode
          ? ytDlpService.carouselChildCodes(url, shortcode).catch(error => {
              if (isBusyError(error)) throw error;
              return [] as string[];
            })
          : Promise.resolve([] as string[]),
        this.resolveInstagramImage(url).catch(error => {
          if (isMediaTypeMismatch(error) || isBusyError(error)) throw error;
          return undefined;
        })
      ]);
      if (codes.length > 1) {
        // Carrossel confirmado: pedido como imagem, o erro de tipo
        // responde na hora, sem baixar o álbum inteiro à toa.
        if (type === 'image') throw mediaTypeMismatch('album');
        imageUrls = await instagramPhotoService.resolveAlbumPhotos(codes);
      }
      if (imageUrls.length === 0 && single) {
        if (type === 'album') throw mediaTypeMismatch('image');
        imageUrls = [single.directUrl];
        metadata = single.metadata;
      }
      if (imageUrls.length === 0) {
        throw new WarningError('Não foi possível obter a foto deste post do Instagram.', 502);
      }
    }

    const realMetadata = await postMetadata;
    metadata = {
      title: metadata.title || realMetadata.title,
      duration: 0,
      author: metadata.author || realMetadata.author,
      thumbnail: metadata.thumbnail || realMetadata.thumbnail
    };
    const storedImages = await Promise.all(
      imageUrls.slice(0, 20).map(imageUrl => storageService.registerRemote(imageUrl, 'image', 'jpg'))
    );
    const images = storedImages.map(stored => storageService.signedUrl(baseUrl, stored.filename));

    return {
      success: true,
      message: images.length > 1 ? 'álbum baixado com sucesso!' : this.successMessage('image'),
      mediaType: 'image',
      downloadUrl: images[0],
      images,
      total: images.length,
      thumbnail: metadata.thumbnail ?? images[0],
      metadata: {
        title: metadata.title,
        duration: 0,
        author: metadata.author,
        thumbnail: metadata.thumbnail ?? images[0]
      }
    };
  }


  /**
   * Página pública da publicação: metadados de compartilhamento sem
   * login. Com identificação de navegador a origem devolve a página
   * de login (ou erro) sem a mídia; lida como os serviços que montam
   * a prévia do link, ela expõe foto, legenda e autor. Se a primeira
   * leitura não trouxer mídia, o endereço móvel é a reserva.
   */
  private async fetchFacebookPublic(url: string): Promise<FacebookPublicMedia | undefined> {
    // Os endereços equivalentes da mesma publicação (foto pelo
    // identificador, permalink antigo) vêm de facebookPublicAttempts:
    // o formato photo/?fbid= só expõe a mídia no endereço móvel
    // básico, lido como prévia de link.
    const attempts = facebookPublicAttempts(url).map(attempt => ({
      url: attempt.url,
      userAgent: attempt.reader === 'preview'
        ? 'Twitterbot/1.0'
        : 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36'
    }));

    for (const attempt of attempts) {
      try {
        const res = await fetchSafeUrl(attempt.url, {
          headers: {
            'User-Agent': attempt.userAgent,
            Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8'
          },
          signal: AbortSignal.timeout(6_000)
        }, { platform: 'facebook' });
        if (!res.ok) {
          await res.body?.cancel().catch(() => undefined);
          continue;
        }
        const media = parseFacebookPublicPage(await readTextWithLimit(res, 2 * 1024 * 1024));
        if (media.imageUrl || media.videoUrl) return media;
      } catch {
        // Próxima leitura; sem mídia em nenhuma, os demais caminhos assumem.
      }
    }
    return undefined;
  }

  /**
   * Título/autor reais da página pública, sem segurar a entrega: a
   * leitura já roda em paralelo com a resolução e só uma espera
   * curta adicional é aceita para não sair com título genérico.
   */
  private async facebookMetadata(
    publicPage: Promise<FacebookPublicMedia | undefined>,
    thumbnail?: string
  ): Promise<MediaMetadata> {
    const media = await Promise.race([
      publicPage.catch(() => undefined),
      new Promise<undefined>(resolve => {
        const timer = setTimeout(() => resolve(undefined), 1_500);
        timer.unref?.();
      })
    ]);
    return {
      title: media?.title,
      duration: 0,
      author: media?.author,
      thumbnail: thumbnail || media?.imageUrl
    };
  }

  /** Imagem de publicação pública do Facebook. */
  private async resolveFacebookImage(url: string): Promise<ResolvedMedia> {
    if (isFacebookVideoUrl(url)) throw mediaTypeMismatch('video');
    const publicPage = this.fetchFacebookPublic(url);
    if (isFacebookPhotoUrl(url)) {
      // Link direto da foto: a página pública dela já traz a imagem
      // no tamanho da publicação, com legenda e autor. Esperar a
      // resolução externa antes só somava tempo — e era nela e nos
      // extratores, que não conhecem esse formato, que o pedido
      // morria. Sem mídia na página, os caminhos abaixo continuam.
      const photoPage = await publicPage;
      if (photoPage?.imageUrl && !photoPage.hasVideoStream) {
        return {
          mediaType: 'image',
          directUrl: photoPage.imageUrl,
          metadata: {
            title: photoPage.title,
            duration: 0,
            author: photoPage.author,
            thumbnail: photoPage.imageUrl
          }
        };
      }
    }
    if (cobaltService.isConfigured()) {
      try {
        const result = await cobaltService.resolve(url, { downloadMode: 'auto' });
        if (result.status === 'picker') {
          const item = cobaltService.pickItem(result.picker, 'photo');
          if (item) {
            return { mediaType: 'image', directUrl: item.url, metadata: await this.facebookMetadata(publicPage, item.thumb) };
          }
          throw mediaTypeMismatch('video');
        }
        if (result.status === 'redirect' || result.status === 'tunnel') {
          if (/\.mp4(?:[?#]|$)/i.test(result.filename || result.url)) throw mediaTypeMismatch('video');
          return { mediaType: 'image', directUrl: result.url, metadata: await this.facebookMetadata(publicPage) };
        }
      } catch (error) {
        if (isMediaTypeMismatch(error)) throw error;
        Logger.warning('Resolução externa do Facebook falhou; usando galeria local.', 'FacebookDownloader');
      }
    }

    const publicMedia = await publicPage;
    if (publicMedia?.hasVideoStream) throw mediaTypeMismatch('video');
    if (publicMedia?.imageUrl) {
      // og:type pode declarar vídeo numa foto, sem fluxo algum: a
      // imagem exposta é a foto da publicação.
      return {
        mediaType: 'image',
        directUrl: publicMedia.imageUrl,
        metadata: {
          title: publicMedia.title,
          duration: 0,
          author: publicMedia.author,
          thumbnail: publicMedia.imageUrl
        }
      };
    }
    // Galeria e checagem de vídeo em paralelo: sem imagem, a
    // resposta de tipo incompatível não espera uma segunda extração
    // em série depois da galeria.
    const [urls, hasVideo] = await Promise.all([
      ytDlpService.galleryDlUrls(url),
      ytDlpService.resolve(url, 'video').then(
        () => true,
        error => {
          if (isBusyError(error)) throw error;
          return false;
        }
      )
    ]);
    const imageUrl = urls.find(candidate => /\.(?:jpe?g|png|webp)(?:[?#]|$)/i.test(candidate));
    if (imageUrl) {
      return { mediaType: 'image', directUrl: imageUrl, metadata: await this.facebookMetadata(publicPage) };
    }
    if (urls.some(candidate => /\.mp4(?:[?#]|$)/i.test(candidate))) throw mediaTypeMismatch('video');
    if (hasVideo) throw mediaTypeMismatch('video');
    throw new WarningError('Não foi possível obter a imagem desta publicação do Facebook.', 502);
  }

  /** Título/autor/capa reais da publicação; sem dado real, vazio. */
  private async instagramMetadata(
    postMetadata: Promise<MediaMetadata>,
    thumbnail?: string
  ): Promise<MediaMetadata> {
    const real = await postMetadata;
    return {
      title: real.title,
      duration: 0,
      author: real.author,
      thumbnail: thumbnail || real.thumbnail
    };
  }

  private async resolveInstagramVideo(url: string): Promise<ResolvedMedia> {
    const postMetadata = instagramPhotoService.getPostMetadata(url).catch(() => ({} as MediaMetadata));
    if (cobaltService.isConfigured()) {
      try {
        const result = await cobaltService.resolve(url, { downloadMode: 'auto' });
        if (result.status === 'redirect' || result.status === 'tunnel') {
          return { mediaType: 'video', directUrl: result.url, suggestedExt: 'mp4', separateAudioUrl: result.audio, metadata: await this.instagramMetadata(postMetadata) };
        }
        if (result.status === 'picker') {
          const item = cobaltService.pickItem(result.picker, 'video');
          if (item) {
            return { mediaType: item.type === 'gif' ? 'gif' : 'video', directUrl: item.url, suggestedExt: 'mp4', metadata: await this.instagramMetadata(postMetadata, item.thumb) };
          }
          // Reel cuja lista só traz a capa: não é publicação de
          // imagem. Cai para o extrator local em vez de responder
          // tipo incompatível contraditório com o link.
          if (isInstagramVideoUrl(url)) {
            throw new WarningError('Não foi possível obter o vídeo desta publicação agora.', 502);
          }
          throw mediaTypeMismatch('image');
        }
      } catch (error) {
        if (isMediaTypeMismatch(error)) throw error;
        Logger.warning('Resolução externa do Instagram falhou; usando extrator local.', 'InstagramDownloader');
      }
    }
    try {
      return await ytDlpService.resolve(url, 'video');
    } catch (error) {
      if (isBusyError(error)) throw error;
      // Publicação de foto pedida como vídeo: confirma a foto e
      // responde o tipo certo em vez do erro genérico do extrator.
      // Em link de reel/vídeo a capa responde como foto: confirmar
      // foto aqui classificaria o reel como imagem. Só publicação
      // comum (/p/) pode ser foto pedida como vídeo.
      if (isInstagramVideoUrl(url)) throw error;
      const hasPhoto = await this.resolveInstagramImage(url).then(() => true, () => false);
      if (hasPhoto) throw mediaTypeMismatch('image');
      throw error;
    }
  }

  private async resolveInstagramImage(url: string): Promise<ResolvedMedia> {
    if (isInstagramVideoUrl(url)) throw mediaTypeMismatch('video');
    const postMetadata = instagramPhotoService.getPostMetadata(url).catch(() => ({} as MediaMetadata));
    if (cobaltService.isConfigured()) {
      try {
        const result = await cobaltService.resolve(url, { downloadMode: 'auto' });
        if (result.status === 'redirect' || result.status === 'tunnel') {
          if (/\.mp4(?:[?#]|$)/i.test(result.filename || result.url)) throw mediaTypeMismatch('video');
          return { mediaType: 'image', directUrl: result.url, metadata: await this.instagramMetadata(postMetadata) };
        }
        if (result.status === 'picker') {
          const item = cobaltService.pickItem(result.picker, 'photo');
          if (item) {
            return { mediaType: 'image', directUrl: item.url, metadata: await this.instagramMetadata(postMetadata, item.thumb) };
          }
          throw mediaTypeMismatch('video');
        }
      } catch (error) {
        if (isMediaTypeMismatch(error)) throw error;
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
      return { mediaType: 'image', directUrl: imageUrl, metadata: await this.instagramMetadata(postMetadata) };
    }
    throw new WarningError('Não foi possível obter a foto deste post do Instagram.', 502);
  }

  private async resolveFacebookVideo(url: string): Promise<ResolvedMedia> {
    // Link direto da foto pedido como vídeo: o formato já diz o
    // tipo, sem gastar resolução externa nem extrator.
    if (isFacebookPhotoUrl(url)) throw mediaTypeMismatch('image');
    const publicPage = this.fetchFacebookPublic(url);
    if (cobaltService.isConfigured()) {
      try {
        const result = await cobaltService.resolve(url, { downloadMode: 'auto' });
        if (result.status === 'redirect' || result.status === 'tunnel') {
          return { mediaType: 'video', directUrl: result.url, suggestedExt: 'mp4', separateAudioUrl: result.audio, metadata: await this.facebookMetadata(publicPage) };
        }
        if (result.status === 'picker') {
          const item = cobaltService.pickItem(result.picker, 'video');
          if (item) {
            return { mediaType: 'video', directUrl: item.url, suggestedExt: 'mp4', metadata: await this.facebookMetadata(publicPage, item.thumb) };
          }
          throw mediaTypeMismatch('image');
        }
      } catch (error) {
        if (isMediaTypeMismatch(error)) throw error;
        Logger.warning('Resolução externa do Facebook falhou; usando extrator local.', 'FacebookDownloader');
      }
    }
    // Foto pedida como vídeo (o padrão do endpoint): a página
    // pública já lida em paralelo confirma a imagem sem fluxo e o
    // erro de tipo responde sem uma extração longa condenada.
    // Link que já é de vídeo (watch, reel, share/v) não espera a
    // página pública: a espera de 1,5s só fazia o pedido perder a
    // vaga na fila do orçamento global sob carga paralela — os
    // outros pedidos entravam antes e este caía no 429 mascarado
    // de erro genérico. A página continua lida em paralelo para a
    // reserva e os metadados.
    if (!isFacebookVideoUrl(url)) {
      const earlyPublic = await Promise.race([
        publicPage.catch(() => undefined),
        new Promise<undefined>(resolve => {
          const timer = setTimeout(() => resolve(undefined), 1_500);
          timer.unref?.();
        })
      ]);
      if (earlyPublic?.imageUrl && !earlyPublic.hasVideoStream) {
        throw mediaTypeMismatch('image');
      }
    }
    try {
      return await ytDlpService.resolve(url, 'video');
    } catch (error) {
      if (isBusyError(error)) throw error;
      // Publicação de foto pedida como vídeo (o padrão do endpoint):
      // a página pública confirma a imagem e responde o tipo certo;
      // se ela declara o fluxo de vídeo, entrega esse fluxo.
      const publicMedia = await publicPage;
      if (publicMedia?.videoUrl) {
        return {
          mediaType: 'video',
          directUrl: publicMedia.videoUrl,
          suggestedExt: 'mp4',
          metadata: { title: publicMedia.title, duration: 0, author: publicMedia.author, thumbnail: publicMedia.imageUrl }
        };
      }
      // Foto pedida como vídeo: sem fluxo e sem formato de link de
      // vídeo, a imagem exposta confirma o tipo certo (og:type pode
      // declarar vídeo mesmo numa foto).
      if (publicMedia?.imageUrl && !isFacebookVideoUrl(url)) throw mediaTypeMismatch('image');
      const urls = await ytDlpService.galleryDlUrls(url).catch(error => {
        if (isBusyError(error)) throw error;
        return [] as string[];
      });
      if (urls.some(candidate => /\.(?:jpe?g|png|webp)(?:[?#]|$)/i.test(candidate))) {
        throw mediaTypeMismatch('image');
      }
      throw new WarningError('Não foi possível obter o vídeo desta publicação do Facebook.', 502);
    }
  }

  private async downloadSoundCloudAudio(url: string, baseUrl: string, signal?: AbortSignal): Promise<DownloadResponseDTO> {
    // Caminho conferido antes da extração: link curto resolve para
    // a faixa, link de álbum/perfil responde o erro simples na
    // hora e parâmetros de compartilhamento não vão para o extrator.
    let trackUrl = url;
    if (isSoundCloudShortUrl(url)) {
      trackUrl = await this.resolveSoundCloudShortUrl(url);
    }
    trackUrl = normalizeSoundCloudTrackUrl(trackUrl);
    // Os links de stream do SoundCloud são listas HLS (não o arquivo):
    // não há entrega por referência aqui. Uma extração só baixa o
    // áudio (fragmentos em paralelo, sem reconversão quando a origem
    // já entrega AAC) e grava os metadados ao lado — antes uma segunda
    // extração em paralelo disputava o limite e somava segundos.
    const tmpBase = join(getTempDir(), `soundcloud-${randomUUID()}`);
    let produced;
    try {
      produced = await ytDlpService.downloadAudioBest(trackUrl, tmpBase, {
        deadlineMs: signal ? 60_000 : 45_000,
        signal,
        writeInfoJson: true
      });
    } catch (error) {
      // Faixa protegida ou só com prévia curta: não é falha
      // passageira nem link errado — a faixa completa não está
      // disponível para download, e a resposta diz isso direto.
      if (extractorFailureDetailOf(error)) {
        throw new WarningError(
          'Esta faixa não está disponível para download completo.',
          422
        );
      }
      if (error instanceof WarningError && error.statusCode === 502) {
        throw new WarningError(
          'Não foi possível obter esta faixa agora. Confira se ela é pública e tente novamente.',
          502
        );
      }
      throw error;
    }
    const metadata = await this.readInfoJsonMetadata(tmpBase, produced.path);
    // Conferência da faixa entregue: a duração real do arquivo
    // precisa acompanhar a duração esperada da faixa. Arquivo bem
    // mais curto é prévia ou download truncado — nunca sai como
    // faixa completa. A duração entregue é a real, medida.
    const actualDuration = await this.probeFileDuration(produced.path);
    if (
      actualDuration !== undefined
      && metadata.duration !== undefined
      && metadata.duration - actualDuration > 15
      && actualDuration < metadata.duration * 0.8
    ) {
      this.removeQuietly(produced.path);
      throw new WarningError(
        'Esta faixa não está disponível para download completo.',
        422
      );
    }
    if (actualDuration !== undefined) metadata.duration = Math.round(actualDuration);
    const stored = await storageService.registerLocalFile(produced.path, 'audio', produced.extension);
    return {
      success: true,
      message: this.successMessage('audio'),
      mediaType: 'audio',
      downloadUrl: storageService.signedUrl(baseUrl, stored.filename),
      thumbnail: metadata.thumbnail,
      metadata: {
        title: metadata.title,
        duration: metadata.duration,
        author: metadata.author,
        thumbnail: metadata.thumbnail
      }
    };
  }

  /** Link curto de compartilhamento: segue um salto validado até a faixa. */
  private async resolveSoundCloudShortUrl(url: string): Promise<string> {
    try {
      const response = await fetchSafeUrl(url, {
        method: 'HEAD',
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
        },
        signal: AbortSignal.timeout(8_000)
      }, { platform: 'soundcloud', maxRedirects: 0 });
      const location = response.headers.get('location');
      await response.body?.cancel().catch(() => undefined);
      if (location && [301, 302, 303, 307, 308].includes(response.status)) {
        return validateSafeUrl(new URL(location, url).toString(), { platform: 'soundcloud' });
      }
    } catch (error) {
      if (error instanceof WarningError) throw error;
      // Sem resolver aqui, o extrator ainda tenta o link curto.
      return url;
    }
    return url;
  }

  /** Metadados reais gravados pela própria extração (sem segunda chamada). */
  private async readInfoJsonMetadata(tmpBase: string, producedPath: string): Promise<MediaMetadata> {
    try {
      const { readFileSync, unlinkSync } = await import('node:fs');
      // O nome do JSON acompanha o modelo de saída: com extensão no
      // destino ele sai como "<arquivo>.info.json", sem ela como
      // "<base>.info.json". Ler só um dos dois perdia título e
      // duração justamente no caminho com conversão.
      const candidates = [
        `${tmpBase}.info.json`,
        `${producedPath}.info.json`,
        producedPath.replace(/\.[a-z0-9]+$/i, '.info.json')
      ];
      let data: Record<string, unknown> | undefined;
      for (const candidate of candidates) {
        try {
          data = JSON.parse(readFileSync(candidate, 'utf8')) as Record<string, unknown>;
          try { unlinkSync(candidate); } catch { /* já removido */ }
          break;
        } catch { /* próximo nome */ }
      }
      if (!data) return {};
      return {
        title: typeof data.title === 'string' ? data.title : undefined,
        duration: typeof data.duration === 'number' && data.duration > 0 ? Math.round(data.duration) : undefined,
        author: typeof data.uploader === 'string' ? data.uploader : undefined,
        thumbnail: typeof data.thumbnail === 'string' ? data.thumbnail : undefined
      };
    } catch {
      return {};
    }
  }

  /**
   * Lê a página do pin e resolve a mídia do tipo pedido. Pin animado
   * guarda a animação como MP4 (ou como .gif original): type=gif
   * devolve o .gif original ou marca o MP4 para conversão, nunca a
   * capa estática rotulada de gif. Tipo incompatível com o pin é erro
   * direto (422), sem cair para os fallbacks.
   */
  /**
   * Objeto público do pin pela leitura de incorporação. Link curto não
   * traz o código do pin: segue os redirecionamentos um a um (cada
   * salto validado) até a URL completa revelar o código.
   */
  private async fetchPinterestWidgetPin(url: string) {
    let pinId = extractPinterestPinId(url);
    let current = url;
    for (let hop = 0; !pinId && hop < 5; hop += 1) {
      const res = await fetchSafeUrl(current, {
        method: 'HEAD',
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, Gecko) Chrome/120.0.0.0 Safari/537.36'
        },
        signal: AbortSignal.timeout(8_000)
      }, { maxRedirects: 0, platform: 'pinterest' });
      const location = res.headers.get('location');
      await res.body?.cancel().catch(() => undefined);
      if (!location) break;
      current = new URL(location, current).toString();
      pinId = extractPinterestPinId(current);
    }
    if (!pinId) return undefined;

    const res = await fetchSafeUrl(
      `https://widgets.pinterest.com/v3/pidgets/pins/info/?pin_ids=${pinId}`,
      {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, Gecko) Chrome/120.0.0.0 Safari/537.36',
          'Accept': 'application/json'
        },
        signal: AbortSignal.timeout(8_000)
      },
      { platform: 'pinterest' }
    );
    if (!res.ok) return undefined;
    return parsePinterestWidgetPin(await readJsonWithLimit(res, 2 * 1024 * 1024));
  }

  private async resolvePinterestMedia(url: string, type: string): Promise<ResolvedMedia | undefined> {
    if (type === 'audio') return undefined;

    const pinCacheKey = canonicalMediaUrl(url);
    let pin = pinterestPinCache.get(pinCacheKey);
    // Fonte leve primeiro: informações do pin em JSON pequeno, sem
    // ler a página inteira (medido: ~7 KB e ~1s, contra ~1,3 MB da
    // página) e sem a barreira de login que às vezes bloqueia a
    // página. Só se ela não responder é que a página é lida.
    if (!pin) pin = await this.fetchPinterestPinInfo(url).catch(() => undefined);

    if (!pin) {
      const fetchPin = async () => {
        const res = await fetchSafeUrl(url, {
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, Gecko) Chrome/120.0.0.0 Safari/537.36',
            'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8'
          },
          signal: AbortSignal.timeout(8_000)
        });
        if (!res.ok) return undefined;
        return parsePinterestPin(await readTextWithLimit(res, MAX_PINTEREST_PAGE_BYTES));
      };

      try {
        pin = await fetchPin();
        // Página bloqueada por login ou já com a mídia definitiva:
        // repetir a leitura não muda nada e só somava segundos.
        const definitive = pin && (pin.authGated || pin.confirmed || pin.videoUrl || pin.gifUrl
          || (pin.imageUrls && pin.imageUrls.length > 1));
        if (pin && !definitive) {
          // A página varia por requisição: parte das respostas vem
          // sem o objeto do pin (só a capa). As leituras de
          // confirmação rodam em paralelo — o pior caso custa uma
          // leitura, não três em série.
          const retries = await Promise.all([
            fetchPin().catch(() => undefined),
            fetchPin().catch(() => undefined)
          ]);
          pin = retries.find(retry => retry?.confirmed)
            ?? retries.find(retry => retry && (retry.imageUrl || retry.gifUrl || retry.videoUrl))
            ?? pin;
        }
      } catch (error) {
        Logger.warning(
          `Leitura da página do pin falhou: ${error instanceof Error ? error.message.slice(0, 160) : 'erro desconhecido'}`,
          'PinterestDownloader'
        );
      }
    }
    // Sem confirmação da página, o parser alternativo da mesma fonte
    // leve pode resolver formatos que o primeiro não reconheceu.
    if (!pin?.confirmed) {
      const widgetPin = await this.fetchPinterestWidgetPin(url).catch(() => undefined);
      if (widgetPin?.confirmed) pin = widgetPin;
    }
    if (!pin) return undefined;
    if (!pin.imageUrl && !pin.gifUrl && !pin.videoUrl) return undefined;
    pinterestPinCache.set(pinCacheKey, pin);

    const metadata: MediaMetadata = {
      title: pin.title,
      duration: pin.videoDuration,
      author: pin.author,
      thumbnail: pin.imageUrl
    };

    if (type === 'video') {
      if (pin.videoUrl) {
        return {
          mediaType: 'video',
          directUrl: pin.videoUrl,
          suggestedExt: 'mp4',
          protocol: pin.videoIsHls ? 'm3u8' : 'https',
          metadata
        };
      }
      if (pin.confirmed) throw mediaTypeMismatch(pin.gifUrl ? 'gif' : 'image');
      return undefined;
    }

    if (type === 'gif') {
      if (pin.gifUrl) {
        return { mediaType: 'gif', directUrl: pin.gifUrl, suggestedExt: 'gif', metadata };
      }
      if (pin.videoUrl) {
        return {
          mediaType: 'gif',
          directUrl: pin.videoUrl,
          suggestedExt: 'gif',
          convertToGif: true,
          metadata
        };
      }
      if (pin.confirmed) throw mediaTypeMismatch('image');
      return undefined;
    }

    // type=image: capa de pin animado não é a imagem da publicação.
    // Pin em páginas com várias imagens é álbum: devolve todas.
    if (pin.videoUrl && !(pin.imageUrls && pin.imageUrls.length > 1)) {
      throw mediaTypeMismatch('video');
    }
    if (pin.gifUrl && !pin.imageUrls) throw mediaTypeMismatch('gif');
    if (pin.imageUrls && pin.imageUrls.length > 1) {
      return {
        mediaType: 'image',
        directUrl: pin.imageUrls[0],
        imageUrls: pin.imageUrls,
        metadata
      };
    }
    if (pin.imageUrl) {
      return { mediaType: 'image', directUrl: pin.imageUrl, metadata };
    }
    return undefined;
  }

  /**
   * Informações do pin pela fonte pública leve. Link curto é
   * resolvido pelos redirecionamentos (sem baixar a página) até o
   * id do pin aparecer. Qualquer falha devolve undefined e a leitura
   * da página assume.
   */
  private async fetchPinterestPinInfo(url: string): Promise<PinterestPinMedia | undefined> {
    let pinId = extractPinterestPinId(url);
    if (!pinId) {
      let current = url;
      for (let redirects = 0; redirects < 4 && !pinId; redirects += 1) {
        const res = await fetchSafeUrl(current, {
          method: 'HEAD',
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, Gecko) Chrome/120.0.0.0 Safari/537.36'
          },
          signal: AbortSignal.timeout(6_000)
        }, { platform: 'pinterest', maxRedirects: 0 });
        const location = res.headers.get('location');
        await res.body?.cancel().catch(() => undefined);
        if (!location) break;
        current = new URL(location, current).toString();
        pinId = extractPinterestPinId(current);
      }
    }
    if (!pinId) return undefined;

    const res = await fetchSafeUrl(
      `https://widgets.pinterest.com/v3/pidgets/pins/info/?pin_ids=${pinId}`,
      {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, Gecko) Chrome/120.0.0.0 Safari/537.36',
          Accept: 'application/json'
        },
        signal: AbortSignal.timeout(6_000)
      },
      { platform: 'pinterest' }
    );
    if (!res.ok) return undefined;
    return parsePinterestPinInfo(await readJsonWithLimit(res, 2 * 1024 * 1024));
  }

  private async resolvePinterestWithFallback(url: string, type: string): Promise<ResolvedMedia | undefined> {
    if (type === 'audio') return undefined;

    // Scraper próprio primeiro: é o caminho mais rápido e já resolve
    // imagem, gif e vídeo a partir dos dados do pin na página. Erro de
    // tipo incompatível é definitivo e não tenta os fallbacks.
    const scraper = await this.resolvePinterestMedia(url, type);
    if (scraper) return scraper;

    if (cobaltService.isConfigured()) {
      try {
        const result = await cobaltService.resolve(url, { downloadMode: 'auto' });
        if (result.status === 'redirect' || result.status === 'tunnel') {
          const isGifFile = /\.gif(?:[?#]|$)/i.test(result.url);
          const isVideoFile = /\.mp4(?:[?#]|$)/i.test(result.url);
          if (type === 'image' && isVideoFile) throw mediaTypeMismatch('video');
          if (type === 'video' && !isVideoFile) throw mediaTypeMismatch(isGifFile ? 'gif' : 'image');
          if (type === 'gif' && !isGifFile && !isVideoFile) throw mediaTypeMismatch('image');
          return {
            mediaType: type === 'video' ? 'video' : type === 'gif' ? 'gif' : 'image',
            directUrl: result.url,
            suggestedExt: type === 'video' ? 'mp4' : type === 'gif' ? 'gif' : undefined,
            convertToGif: type === 'gif' && isVideoFile,
            metadata: { title: 'Pinterest Media', duration: 0, author: 'Pinterest' }
          };
        }
        if (result.status === 'picker') {
          const wanted = type === 'video' ? 'video' : type === 'gif' ? 'gif' : 'photo';
          const item = cobaltService.pickItem(result.picker, wanted);
          if (!item) {
            const actual = result.picker[0]?.type;
            throw mediaTypeMismatch(actual === 'photo' ? 'image' : actual === 'gif' ? 'gif' : 'video');
          }
          return {
            mediaType: type === 'video' ? 'video' : type === 'gif' ? 'gif' : 'image',
            directUrl: item.url,
            suggestedExt: type === 'video' ? 'mp4' : type === 'gif' ? 'gif' : undefined,
            convertToGif: type === 'gif' && item.type === 'video',
            metadata: { title: 'Pinterest Media', duration: 0, author: 'Pinterest', thumbnail: item.thumb }
          };
        }
      } catch (error) {
        if (isMediaTypeMismatch(error)) throw error;
        Logger.warning('Resolução externa do Pinterest falhou; usando extrator local.', 'PinterestDownloader');
      }
    }

    try {
      // O extrator às vezes devolve a URL da própria página do pin:
      // isso não é mídia e não pode virar arquivo nem erro de tipo.
      const urls = (await ytDlpService.galleryDlUrls(url))
        .filter(candidate => !/pinterest\.[a-z.]+\/pin\//i.test(candidate));
      const gifUrl = urls.find(candidate => /\.gif(?:[?#]|$)/i.test(candidate));
      const mp4Url = urls.find(candidate => /\.mp4(?:[?#]|$)/i.test(candidate));
      const hlsUrl = urls.find(candidate => /\.m3u8(?:[?#]|$)/i.test(candidate));
      const videoUrl = mp4Url ?? hlsUrl;
      const imageUrl = urls.find(candidate => /\.(?:jpe?g|png|webp)(?:[?#]|$)/i.test(candidate));

      if (type === 'video') {
        if (videoUrl) {
          return {
            mediaType: 'video',
            directUrl: videoUrl,
            suggestedExt: 'mp4',
            protocol: mp4Url ? 'https' : 'm3u8',
            metadata: { title: 'Pinterest Media', duration: 0, author: 'Pinterest' }
          };
        }
        if (gifUrl || imageUrl) throw mediaTypeMismatch(gifUrl ? 'gif' : 'image');
      } else if (type === 'gif') {
        if (gifUrl) {
          return {
            mediaType: 'gif',
            directUrl: gifUrl,
            suggestedExt: 'gif',
            metadata: { title: 'Pinterest Media', duration: 0, author: 'Pinterest' }
          };
        }
        if (videoUrl) {
          return {
            mediaType: 'gif',
            directUrl: videoUrl,
            suggestedExt: 'gif',
            convertToGif: true,
            metadata: { title: 'Pinterest Media', duration: 0, author: 'Pinterest' }
          };
        }
        if (imageUrl) throw mediaTypeMismatch('image');
      } else {
        if (imageUrl && !videoUrl && !gifUrl) {
          return {
            mediaType: 'image',
            directUrl: imageUrl,
            metadata: { title: 'Pinterest Media', duration: 0, author: 'Pinterest' }
          };
        }
        if (videoUrl) throw mediaTypeMismatch('video');
        if (gifUrl) throw mediaTypeMismatch('gif');
      }
    } catch (error) {
      if (isMediaTypeMismatch(error)) throw error;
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
        const json = (await readJsonWithLimit(res, 2 * 1024 * 1024)) as any;
      if (json.code === 0 && json.data) {
        const cover = json.data.cover || json.data.origin_cover || json.data.music_info?.cover;
        if (type === 'audio') {
          return {
            mediaType: 'audio',
            directUrl: json.data.music,
            // A faixa da publicação é AAC em contêiner M4A (medido:
            // arquivo entregue como .mp3 não decodificava como MP3).
            suggestedExt: 'm4a',
            metadata: {
              title: json.data.music_info?.title || extractTikTokTitle(json.data),
              duration: json.data.music_info?.duration || json.data.duration || 0,
              author: json.data.music_info?.author || json.data.author?.nickname,
              thumbnail: cover
            }
          };
        }

        const videoUrl = pickTikTokVideoUrl(json.data);
        if (!videoUrl && Array.isArray(json.data.images) && json.data.images.length > 0) {
          throw mediaTypeMismatch('image', 'Use o endpoint de imagens do TikTok.');
        }
        if (videoUrl) {
          return {
            mediaType: 'video',
            directUrl: videoUrl,
            suggestedExt: 'mp4',
            metadata: {
              title: extractTikTokTitle(json.data),
              duration: json.data.duration || 0,
              author: json.data.author?.nickname || json.data.author?.unique_id,
              thumbnail: cover
            }
          };
        }
      }
      // Resposta definitiva sem mídia: não há o que retentar.
      return undefined;
      } catch (err: any) {
        if (isMediaTypeMismatch(err)) throw err;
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
      const data = await readJsonWithLimit(response, 256 * 1024) as any;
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
    throw new WarningError('Esta mídia não está disponível para download.', 502);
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
