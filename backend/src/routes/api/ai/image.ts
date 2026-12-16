import { authMiddleware } from '@middlewares/authMiddleware';
import { DangerError, InvalidParameterError } from '@errors/index';
import { jsonResponse, readJsonBodyLimited } from '@utils/request.util';
import { resolvePublicBaseUrl } from '@utils/publicBaseUrl.util';
import {
  IMAGE_MODEL_NAMES,
  generateImage,
  randomSeed,
  type ImageModel
} from '@services/imageGeneration.service';

// Geração de imagem síncrona (fluxo legado): POST /api/ai/image devolve a
// imagem pronta na mesma resposta. O fluxo recomendado é o assíncrono por
// trabalhos (POST /api/jobs com type "image" + GET /api/jobs/:id), que
// responde 202 na hora e nunca trava a conexão enquanto a imagem é gerada.
// O nível gratuito permite 1 geração a cada 45s por IP de saída; quando o
// limite é atingido, a resposta é 429 com Retry-After — nunca um progresso
// inventado. Com a chave registrada configurada (IMAGE_GEN_API_KEY), o
// intervalo mínimo não se aplica.

const IMAGE_LIMITS = {
  promptMaxLength: 2000,
  dimensionMin: 64,
  dimensionMax: 2048,
  seedMin: 0,
  seedMax: 2147483647
} as const;

// Campos do contrato antigo (job assíncrono) que não existem mais: rejeitar
// com mensagem clara em vez de ignorar em silêncio.
const REMOVED_FIELDS = ['negative_prompt', 'steps', 'r2', 'webhook'] as const;

export interface ParsedImageGenerationBody {
  prompt: string;
  model: ImageModel;
  width?: number;
  height?: number;
  seed: number;
}

function parseDimension(value: unknown, field: 'width' | 'height'): number | undefined {
  if (value === undefined) return undefined;
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < IMAGE_LIMITS.dimensionMin || parsed > IMAGE_LIMITS.dimensionMax) {
    throw new InvalidParameterError(
      `O campo "${field}" deve ser um número inteiro entre ${IMAGE_LIMITS.dimensionMin} e ${IMAGE_LIMITS.dimensionMax}.`
    );
  }
  return parsed;
}

function parseSeed(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < IMAGE_LIMITS.seedMin || parsed > IMAGE_LIMITS.seedMax) {
    throw new InvalidParameterError(
      `O campo "seed" deve ser um número inteiro entre ${IMAGE_LIMITS.seedMin} e ${IMAGE_LIMITS.seedMax}.`
    );
  }
  return parsed;
}

function parseModel(value: unknown): ImageModel {
  if (value === undefined) return 'flux';
  if (typeof value !== 'string' || !(IMAGE_MODEL_NAMES as readonly string[]).includes(value)) {
    throw new InvalidParameterError(`O campo "model" deve ser um dos valores: ${IMAGE_MODEL_NAMES.join(', ')}.`);
  }
  return value as ImageModel;
}

/** Valida o corpo de geração de imagem (usado pela rota síncrona e pela rota de trabalhos). */
export function parseImageGenerationBody(body: Record<string, unknown>): ParsedImageGenerationBody {
  for (const field of REMOVED_FIELDS) {
    if (body[field] !== undefined) {
      throw new InvalidParameterError(
        `O campo "${field}" não é mais suportado: a geração de imagem agora é síncrona ou por trabalhos e não aceita esse ajuste.`
      );
    }
  }

  if (typeof body.prompt !== 'string' || !body.prompt.trim()) {
    throw new InvalidParameterError('O campo "prompt" é obrigatório.');
  }
  if (body.prompt.trim().length > IMAGE_LIMITS.promptMaxLength) {
    throw new InvalidParameterError(`O campo "prompt" deve ter no máximo ${IMAGE_LIMITS.promptMaxLength} caracteres.`);
  }

  const params: Record<string, unknown> = {};
  if (body.params !== undefined) {
    if (!body.params || typeof body.params !== 'object' || Array.isArray(body.params)) {
      throw new InvalidParameterError('O campo "params" deve ser um objeto JSON.');
    }
    Object.assign(params, body.params);
    for (const field of REMOVED_FIELDS) {
      if (params[field] !== undefined) {
        throw new InvalidParameterError(
          `O campo "params.${field}" não é mais suportado: a geração de imagem agora é síncrona ou por trabalhos e não aceita esse ajuste.`
        );
      }
    }
  }

  return {
    prompt: body.prompt.trim(),
    model: parseModel(body.model ?? params.model),
    width: parseDimension(body.width ?? params.width, 'width'),
    height: parseDimension(body.height ?? params.height, 'height'),
    seed: parseSeed(body.seed ?? params.seed) ?? randomSeed()
  };
}

async function readJsonBody(req: Request): Promise<Record<string, unknown>> {
  try {
    return (await readJsonBodyLimited(req, 64 * 1024)) as Record<string, unknown>;
  } catch (error) {
    if (error instanceof DangerError && error.statusCode === 413) throw error;
    throw new InvalidParameterError('Envie um corpo JSON válido.');
  }
}

export async function imageGenerationRoute(req: Request): Promise<Response> {
  if (req.method !== 'POST') throw new DangerError('Método não permitido. Use POST.', 405);
  authMiddleware(req);

  const body = await readJsonBody(req);
  const params = parseImageGenerationBody(body);
  const baseUrl = resolvePublicBaseUrl(req, new URL(req.url));
  // Síncrono não segura a conexão esperando slot por dezenas de
  // segundos: acima disso responde 429 com o tempo real e o caminho
  // de trabalhos (POST /api/jobs) continua disponível.
  const result = await generateImage(params, { baseUrl, maxQueueWaitMs: 12_000 });
  return jsonResponse({ success: true, ...result });
}
