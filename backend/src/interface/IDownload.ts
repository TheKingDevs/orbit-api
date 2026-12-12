import { DownloadContext, DownloadRequestDTO, DownloadResponseDTO } from '@apptypes/download.type';
import type { MediaType } from '@services/storage.service';

export interface MediaMetadata {
  title?: string;
  duration?: number;
  author?: string;
  thumbnail?: string;
}

export interface ResolvedMedia {
  mediaType: MediaType;
  directUrl: string;
  suggestedExt?: string;
  metadata: MediaMetadata;
  /**
   * Verdadeiro quando o formato direto é só áudio (sem faixa de vídeo):
   * só então a entrega por referência é válida para áudio. Formatos
   * combinados (ex.: mp4 progressivo) precisam de extração do áudio.
   */
  audioOnly?: boolean;
  /**
   * Protocolo do formato direto (ex.: https, m3u8_native). Só URLs
   * progressivas (http/https) podem ser entregues por referência; listas
   * de reprodução (HLS/DASH) não são o arquivo de mídia.
   */
  protocol?: string;
}

export interface IDownloaderService {
  processDownload(dto: DownloadRequestDTO, context?: DownloadContext): Promise<DownloadResponseDTO>;
  resolveMediaUrl(dto: DownloadRequestDTO): Promise<ResolvedMedia>;
}
