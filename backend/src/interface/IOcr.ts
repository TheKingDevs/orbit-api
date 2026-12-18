import type { OcrLanguage } from '@apptypes/ai.type';

export interface OcrResult {
  text: string;
  language: string;
}

export interface IOcrService {
  recognize(data: Uint8Array, language: OcrLanguage): Promise<OcrResult>;
}
