import { DangerError, InvalidParameterError } from '@errors/index';
import { authMiddleware } from '@middlewares/authMiddleware';
import { askTextAi, type TextAiProfile } from '@services/textAi.service';
import { assertReadMethod, jsonResponse, readJsonBodyLimited } from '@utils/request.util';

const MAX_QUERY_CHARS = 8_000;
const MAX_BODY_BYTES = 64 * 1024;

// IA de texto em um endereço só: o parâmetro "model" escolhe o perfil
// (rapido, padrão, ou equilibrado) sem expor o modelo interno, que pode
// mudar conforme a disponibilidade gratuita. Os endereços antigos por
// modelo foram removidos e respondem 410 apontando para cá.
function parseProfile(value: unknown): TextAiProfile {
  if (value === undefined || value === null || value === '') return 'rapido';
  if (value === 'rapido' || value === 'equilibrado') return value;
  throw new InvalidParameterError("O parâmetro 'model' deve ser 'rapido' ou 'equilibrado'.");
}

export async function textoRoute(req: Request, url: URL): Promise<Response> {
  assertReadMethod(req);
  authMiddleware(req);

  let query: string | undefined;
  let model: unknown = url.searchParams.get('model') ?? undefined;
  for (const name of ['query', 'prompt', 'q', 'text']) {
    const value = url.searchParams.get(name);
    if (value?.trim()) {
      query = value.trim();
      break;
    }
  }

  if (!query && req.method.toUpperCase() === 'POST') {
    const contentLength = Number(req.headers.get('content-length') || 0);
    if (contentLength > MAX_BODY_BYTES) {
      throw new DangerError('Corpo da requisição muito grande. O limite é de 64 KB.', 413);
    }
    const contentType = (req.headers.get('content-type') || '').toLowerCase();
    let body: Record<string, unknown> = {};
    try {
      if (contentType.startsWith('application/json')) {
        body = (await readJsonBodyLimited(req, MAX_BODY_BYTES)) as Record<string, unknown>;
      } else if (
        contentType.startsWith('application/x-www-form-urlencoded') ||
        contentType.startsWith('multipart/form-data')
      ) {
        body = Object.fromEntries((await req.formData()).entries());
      }
    } catch (error) {
      if (error instanceof DangerError && error.statusCode === 413) throw error;
      throw new InvalidParameterError('Envie um corpo de requisição válido.');
    }
    if (body && typeof body === 'object' && !Array.isArray(body)) {
      for (const name of ['query', 'prompt', 'q', 'text']) {
        const value = body[name];
        if (typeof value === 'string' && value.trim()) {
          query = value.trim();
          break;
        }
      }
      if (model === undefined && typeof body.model === 'string') model = body.model;
    }
  }

  if (!query) {
    throw new InvalidParameterError("O parâmetro 'query' é obrigatório.");
  }
  if (query.length > MAX_QUERY_CHARS) {
    throw new InvalidParameterError(
      `O parâmetro 'query' excede o limite de ${MAX_QUERY_CHARS} caracteres.`
    );
  }

  const profile = parseProfile(model);
  const resposta = await askTextAi(query, profile);
  return jsonResponse({ success: true, model: profile, resposta });
}

/** Endereços antigos por modelo: removidos, com orientação de migração. */
export function legacyTextAiRoute(): never {
  throw new DangerError(
    'Este endereço foi removido. Use GET ou POST /api/ai/texto?query=... (parâmetro opcional model=rapido ou model=equilibrado).',
    410
  );
}
