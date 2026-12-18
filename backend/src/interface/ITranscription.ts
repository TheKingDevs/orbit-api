import { TranscribeLanguage, TranscriptionResult } from '@apptypes/transcribe.type';

export interface TranscriptionInput {
  /**
   * Posse transferida: após gravar o arquivo em disco, o serviço
   * solta este buffer (data vira vazio) para não segurá-lo durante
   * toda a transcrição. Quem chama não deve reutilizar o objeto.
   */
  data: Uint8Array | ArrayBuffer;
  filename?: string;
  mimeType?: string;
}

export interface AudioUploadPayload {
  languageInput: Record<string, unknown>;
  input: TranscriptionInput;
}

export interface TranscriptionEngineResult {
  text: string;
  language: string;
}

export interface ITranscriptionEngine {
  transcribe(
    samples: Float32Array,
    sampleRate: number,
    language: TranscribeLanguage
  ): Promise<TranscriptionEngineResult>;
}

export interface ITranscriptionService {
  transcribe(input: TranscriptionInput, language: TranscribeLanguage): Promise<TranscriptionResult>;
}
