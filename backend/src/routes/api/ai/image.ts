import { authMiddleware } from '@middlewares/authMiddleware';
import { DangerError, InvalidParameterError } from '@errors/index';
import { jsonResponse } from '@utils/request.util';
import { APP_VERSION } from '@utils/appVersion';
import { hordeTimeoutMs } from '@utils/timeout.util';
import { validateSafeUrl } from '@utils/urlSecurity.util';

const HORDE_API = 'https://aihorde.net/api/v2';

const IMAGE_LIMITS = {
  promptMaxLength: 2000,
  dimensionMin: 64,
  dimensionMax: 2048,
  stepsMin: 1,
  stepsMax: 50
} as const;

/**
 * Cabeçalhos do serviço de geração. Sem chave configurada, usa a chave
 * anônima pública definida pelo próprio serviço (sequência de zeros): o
 * serviço exige o cabeçalho `apikey` mesmo para uso anônimo e rejeita a
 * requisição (400) quando ele está ausente. Não é uma credencial: é o
 * identificador público de uso anônimo do serviço.
 */
function hordeHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'Client-Agent': `Orbit-API:${APP_VERSION}:github.com/orbit-api`
  };
  headers.apikey = process.env.AIHORDE_API_KEY?.trim() || '0000000000';
  return headers;
}

async function fetchHorde(url: string, init?: RequestInit): Promise<Response> {
  // O serviço de geração pode demorar a responder na primeira chamada;
  // 1 retentativa só em tempo limite, com o limite maior (30s por padrão).
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(hordeTimeoutMs())
      });
    } catch (error) {
      const timedOut = error instanceof Error && error.name === 'TimeoutError';
      if (timedOut && attempt === 0) continue;
      throw new DangerError(
        timedOut
          ? 'O serviço de geração de imagem excedeu o tempo limite.'
          : 'Não foi possível consultar o serviço de geração de imagem.',
        timedOut ? 504 : 502
      );
    }
  }
  throw new DangerError('Não foi possível consultar o serviço de geração de imagem.', 502);
}

export async function imageGenerationRoute(req: Request): Promise<Response> {
  if (req.method !== 'POST') throw new DangerError('Método não permitido. Use POST.', 405);
  authMiddleware(req);

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    throw new InvalidParameterError('Envie um corpo JSON válido.');
  }

  if (typeof body.prompt !== 'string' || !body.prompt.trim()) {
    throw new InvalidParameterError('O campo "prompt" é obrigatório.');
  }
  if (body.prompt.trim().length > IMAGE_LIMITS.promptMaxLength) {
    throw new InvalidParameterError(`O campo "prompt" deve ter no máximo ${IMAGE_LIMITS.promptMaxLength} caracteres.`);
  }

  const negativePrompt = typeof body.negative_prompt === 'string' ? body.negative_prompt.trim() : '';
  const payload: Record<string, unknown> = {
    prompt: negativePrompt ? `${body.prompt.trim()} ### ${negativePrompt}` : body.prompt.trim()
  };
  const params: Record<string, unknown> = {};
  if (body.params !== undefined) {
    if (!body.params || typeof body.params !== 'object' || Array.isArray(body.params)) {
      throw new InvalidParameterError('O campo "params" deve ser um objeto JSON.');
    }
    Object.assign(params, body.params);
  }
  for (const key of ['width', 'height', 'steps'] as const) {
    if (body[key] === undefined) continue;
    const value = typeof body[key] === 'number' ? body[key] : Number(body[key]);
    const min = key === 'steps' ? IMAGE_LIMITS.stepsMin : IMAGE_LIMITS.dimensionMin;
    const max = key === 'steps' ? IMAGE_LIMITS.stepsMax : IMAGE_LIMITS.dimensionMax;
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      throw new InvalidParameterError(`O campo "${key}" deve ser um número inteiro entre ${min} e ${max}.`);
    }
    params[key] = value;
  }
  if (Object.keys(params).length) payload.params = params;
  for (const field of ['r2', 'webhook'] as const) {
    if (body[field] === undefined) continue;
    if (typeof body[field] !== 'string') {
      throw new InvalidParameterError(`O campo "${field}" deve ser uma URL válida.`);
    }
    payload[field] = validateSafeUrl(body[field], { fieldName: field });
  }

  const response = await fetchHorde(`${HORDE_API}/generate/async`, {
    method: 'POST',
    headers: hordeHeaders(),
    body: JSON.stringify(payload)
  });

  const data = await response.json().catch(() => null);
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new DangerError('O serviço de geração de imagem retornou uma resposta inválida.', 502);
  }
  if (!response.ok) {
    const message = typeof data?.message === 'string' ? data.message : 'Falha ao solicitar geração ao AI Horde.';
    throw new DangerError(message, response.status >= 500 ? 502 : response.status);
  }
  return jsonResponse(data, response.status);
}

export async function imageGenerationStatusRoute(req: Request, url: URL): Promise<Response> {
  if (req.method !== 'GET') throw new DangerError('Método não permitido. Use GET.', 405);
  authMiddleware(req, undefined, false);
  const id = url.searchParams.get('id')?.trim();
  if (!id || !/^[a-zA-Z0-9-]+$/.test(id)) throw new InvalidParameterError('Informe um id de geração válido.');

  const response = await fetchHorde(`${HORDE_API}/generate/status/${encodeURIComponent(id)}`, {
    headers: hordeHeaders()
  });
  const data = await response.json().catch(() => null);
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new DangerError('O serviço de geração de imagem retornou uma resposta inválida.', 502);
  }
  if (!response.ok) {
    const message = typeof data?.message === 'string' ? data.message : 'Falha ao consultar o AI Horde.';
    throw new DangerError(message, response.status >= 500 ? 502 : response.status);
  }
  return jsonResponse(data);
}
