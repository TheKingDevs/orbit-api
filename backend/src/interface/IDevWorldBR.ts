import { SdkResponse } from '@apptypes/devworldbr.type';

export interface IDevWorldBRService {
  shazam(audioUrl: string | undefined | null): Promise<SdkResponse>;
  gpt(query: string | undefined | null): Promise<SdkResponse>;
  groq(query: string | undefined | null): Promise<SdkResponse>;
  gemini(query: string | undefined | null): Promise<SdkResponse>;
  ytSearch(query: string | undefined | null): Promise<SdkResponse>;
  ytSearchV2(query: string | undefined | null): Promise<SdkResponse>;
  youtubeMediaSource(url: string | undefined | null, type: 'audio' | 'video'): string;
  tiktokImages(url: string | undefined | null): Promise<SdkResponse>;
}
