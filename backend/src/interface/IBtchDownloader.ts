import type { BtchDownloadPlatform } from '@apptypes/download.type';

export type BtchMediaKind = 'auto' | 'video' | 'image';

export interface IBtchDownloaderService {
  download(
    platform: BtchDownloadPlatform,
    rawUrl: string | undefined | null,
    type?: BtchMediaKind
  ): Promise<Record<string, unknown>>;
}
