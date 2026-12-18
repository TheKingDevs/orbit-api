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
  /** Verdadeiro quando o formato direto já traz faixa de áudio (vídeo com som). */
  hasAudio?: boolean;
  /**
   * Protocolo do formato direto (ex.: https, m3u8_native). Só URLs
   * progressivas (http/https) podem ser entregues por referência; listas
   * de reprodução (HLS/DASH) não são o arquivo de mídia.
   */
  protocol?: string;
  /** Verdadeiro quando o arquivo direto já traz faixa de áudio. */
  hasAudio?: boolean;
  /**
   * Verdadeiro quando a URL direta é só o fluxo de vídeo (mudo) e o
   * áudio vem em fluxo separado: é preciso baixar e montar os dois
   * antes de entregar, nunca entregar a URL sozinha.
   */
  needsMux?: boolean;
  /** URL do fluxo de áudio separado, quando a origem o entrega à parte. */
  separateAudioUrl?: string;
  /**
   * Verdadeiro quando a URL direta é o MP4 de uma animação pedida como
   * GIF: o arquivo precisa ser baixado e convertido para GIF animado
   * antes de entregar, nunca entregue como imagem estática.
   */
  convertToGif?: boolean;
  /** Todas as imagens de um álbum/carrossel, na ordem da publicação. */
  imageUrls?: string[];
  cached?: boolean;
}

export interface IDownloaderService {
  processDownload(dto: DownloadRequestDTO, context?: DownloadContext): Promise<DownloadResponseDTO>;
  resolveMediaUrl(dto: DownloadRequestDTO): Promise<ResolvedMedia>;
}
