import { SdkResponse } from '@apptypes/devworldbr.type';

export interface IDevWorldBRService {
  shazam(audioUrl: string | undefined | null): Promise<SdkResponse>;
  ytSearch(query: string | undefined | null, limit?: number): Promise<SdkResponse>;
  ytSearchV2(query: string | undefined | null, limit?: number): Promise<SdkResponse>;
  youtubeMediaSource(url: string | undefined | null, type: 'audio' | 'video'): string;
  hasProviderKey(): boolean;
  downloadYoutubeMediaToFile(
    url: string,
    type: 'audio' | 'video',
    filePath: string,
    options: { signal?: AbortSignal; timeoutMs: number; maxBytes: number }
  ): Promise<void>;
  tiktokImages(url: string | undefined | null): Promise<SdkResponse>;
}
