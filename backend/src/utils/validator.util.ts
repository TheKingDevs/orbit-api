import { DownloadSchema, DownloadRequestDTO } from '@apptypes/download.type';
import { CanvasSchema, CanvasDTO } from '@apptypes/canvas.type';
import { TtpSchema, TtpDTO } from '@apptypes/ttp.type';
import { TranscribeSchema, TranscribeDTO } from '@apptypes/transcribe.type';
import { StickerSchema, StickerDTO } from '@apptypes/sticker.type';
import { CreateUserSchema, CreateUserDTO } from '@apptypes/user.type';
import {
  AudioSummarizeOptionsSchema,
  AudioSummarizeOptionsDTO,
  OcrSchema,
  OcrDTO,
  SummarizeSchema,
  SummarizeDTO
} from '@apptypes/ai.type';
import { InvalidParameterError } from '@errors/index';


/**
 * Detalhe de validação sempre em português simples: mensagem própria
 * do schema passa; o texto padrão da biblioteca de validação (em
 * inglês, com nome de tipo interno) vira orientação pelo campo.
 */
const DEFAULT_VALIDATION_MESSAGE =
  /^(Required|Invalid|Expected|Too (big|small)|String must|Number must|Array must|Unrecognized key)/;

function formatIssues(issues: { path: (string | number)[]; message: string }[]) {
  return issues.map(err => {
    const field = err.path.join('.');
    const message = DEFAULT_VALIDATION_MESSAGE.test(err.message)
      ? field
        ? `Valor inválido para "${field}". Confira o parâmetro e tente novamente.`
        : 'Confira os parâmetros enviados e tente novamente.'
      : err.message;
    return { field, message };
  });
}

const ANIMATION_ONLY_FIELDS = ['effect', 'efeito', 'duration', 'durationSeconds', 'fps'] as const;

/**
 * Sticker parado não tem animação: parâmetro de animação enviado para
 * ele é erro simples apontando o recurso animado, em vez de ser
 * ignorado em silêncio (quem mandava achava que tinha efeito).
 */
export function assertNoAnimationParams(payload: Record<string, unknown>, animatedPath: string): void {
  const sent = ANIMATION_ONLY_FIELDS.filter(field => payload[field] !== undefined && payload[field] !== '');
  if (sent.length > 0) {
    throw new InvalidParameterError(
      `O parâmetro "${sent[0]}" só funciona no sticker animado. Use ${animatedPath}.`
    );
  }
}

export class ValidatorUtil {
  static validateDownloadPayload(body: any): DownloadRequestDTO {
    const result = DownloadSchema.safeParse(body);
    if (!result.success) {
      const formattedErrors = formatIssues(result.error.issues);
      throw new InvalidParameterError('Parâmetros de download inválidos.', formattedErrors);
    }
    return result.data;
  }

  static validateCanvasPayload(query: any): CanvasDTO {
    const result = CanvasSchema.safeParse(query);
    if (!result.success) {
      const formattedErrors = formatIssues(result.error.issues);
      throw new InvalidParameterError('Parâmetros do Canvas inválidos.', formattedErrors);
    }
    return result.data;
  }

  static validateTtpPayload(query: any): TtpDTO {
    const result = TtpSchema.safeParse(query);
    if (!result.success) {
      const formattedErrors = formatIssues(result.error.issues);
      throw new InvalidParameterError('Parâmetros do TTP/ATTP inválidos.', formattedErrors);
    }
    return result.data;
  }

  static validateTranscribePayload(payload: any): TranscribeDTO {
    const result = TranscribeSchema.safeParse(payload);
    if (!result.success) {
      const formattedErrors = formatIssues(result.error.issues);
      throw new InvalidParameterError('Parâmetros de transcrição inválidos.', formattedErrors);
    }
    return result.data;
  }

  static validateOcrPayload(payload: any): OcrDTO {
    const result = OcrSchema.safeParse(payload);
    if (!result.success) {
      const formattedErrors = formatIssues(result.error.issues);
      throw new InvalidParameterError('Parâmetros de OCR inválidos.', formattedErrors);
    }
    return result.data;
  }

  static validateSummarizePayload(payload: any): SummarizeDTO {
    const result = SummarizeSchema.safeParse(payload);
    if (!result.success) {
      const formattedErrors = formatIssues(result.error.issues);
      throw new InvalidParameterError('Parâmetros de resumo inválidos.', formattedErrors);
    }
    return result.data;
  }

  static validateAudioSummarizeOptions(payload: any): AudioSummarizeOptionsDTO {
    const result = AudioSummarizeOptionsSchema.safeParse(payload);
    if (!result.success) {
      const formattedErrors = formatIssues(result.error.issues);
      throw new InvalidParameterError('Opções de resumo inválidas.', formattedErrors);
    }
    return result.data;
  }

  static validateStickerPayload(
    payload: any,
    // O mesmo esquema valida os Efeitos do Canvas: a mensagem precisa
    // citar o recurso que a pessoa chamou, nunca outro.
    context: 'sticker' | 'efeitos' = 'sticker'
  ): StickerDTO {
    const result = StickerSchema.safeParse(payload);
    if (!result.success) {
      const formattedErrors = formatIssues(result.error.issues);
      throw new InvalidParameterError(
        context === 'efeitos'
          ? 'Parâmetros dos efeitos inválidos.'
          : 'Parâmetros do sticker inválidos.',
        formattedErrors
      );
    }
    return result.data;
  }

  static validateUserCreation(body: any): CreateUserDTO {
    const result = CreateUserSchema.safeParse(body);
    if (!result.success) {
      const formattedErrors = formatIssues(result.error.issues);
      throw new InvalidParameterError('Dados do usuário inválidos.', formattedErrors);
    }
    return result.data;
  }
}
