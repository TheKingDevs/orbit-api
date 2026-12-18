import { InvalidParameterError, DangerError } from '@errors/index';

const SAFE_METHODS = new Set(['GET', 'POST']);

export function assertReadMethod(req: Request): void {
  if (!SAFE_METHODS.has(req.method.toUpperCase())) {
    throw new DangerError('Método não permitido. Use GET ou POST.', 405);
  }
}

// O corpo só pode ser lido uma vez: rotas que consultam dois
// parâmetros em sequência (ex.: url e depois name, ou url e type)
// reutilizam a mesma leitura em vez de reler um corpo já consumido
// e concluir, errado, que o segundo parâmetro não veio.
const parsedBodyCache = new WeakMap<Request, Promise<Record<string, unknown>>>();

function readBodyParams(req: Request): Promise<Record<string, unknown>> {
  const cached = parsedBodyCache.get(req);
  if (cached) return cached;

  const parsed = (async (): Promise<Record<string, unknown>> => {
    const contentType = (req.headers.get('content-type') || '').toLowerCase();
    const declaredLength = Number(req.headers.get('content-length') || 0);
    if (Number.isFinite(declaredLength) && declaredLength > 1024 * 1024) {
      throw new DangerError('Corpo da requisição muito grande.', 413);
    }

    try {
      if (contentType.startsWith('application/json')) {
        const body: any = await readJsonBodyLimited(req, 64 * 1024);
        return body && typeof body === 'object' ? body : {};
      }

      if (contentType.startsWith('application/x-www-form-urlencoded') || contentType.startsWith('multipart/form-data')) {
        const form = await req.formData();
        const params: Record<string, unknown> = {};
        for (const [name, value] of form.entries()) {
          if (typeof value === 'string' && !(name in params)) params[name] = value;
        }
        return params;
      }
    } catch (error: any) {
      if (error instanceof InvalidParameterError || error instanceof DangerError) throw error;
      throw new InvalidParameterError('Não foi possível ler os parâmetros enviados no corpo da requisição.');
    }

    return {};
  })();

  parsedBodyCache.set(req, parsed);
  return parsed;
}

/** Nome de busca (play/Spotify): acima do limite é erro, não corte silencioso. */
export function assertSearchNameLength(name: string, max = 500): string {
  const trimmed = name.trim();
  if (trimmed.length > max) {
    throw new InvalidParameterError(`O parâmetro "name" deve ter no máximo ${max} caracteres.`);
  }
  return trimmed;
}

/**
 * Parâmetros da query mesclados com o corpo POST (JSON ou form):
 * recurso de leitura aceita os dois jeitos, com a query tendo
 * prioridade quando o mesmo campo vem nos dois.
 */
export async function readRequestParams(
  req: Request,
  url: URL
): Promise<Record<string, unknown>> {
  const params: Record<string, unknown> = {};
  if (req.method.toUpperCase() === 'POST') {
    const body = await readBodyParams(req);
    for (const [key, value] of Object.entries(body)) {
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        params[key] = value;
      }
    }
  }
  for (const [key, value] of url.searchParams.entries()) params[key] = value;
  return params;
}

export async function readRequestParam(
  req: Request,
  url: URL,
  names: string[]
): Promise<string | undefined> {
  for (const name of names) {
    const value = url.searchParams.get(name);

    if (value && value.trim()) {
      return value.trim();
    }
  }

  if (req.method.toUpperCase() !== 'POST') {
    return undefined;
  }

  const body = await readBodyParams(req);
  for (const name of names) {
    const value = body[name];
    if (typeof value === 'string' && value.trim()) {
      return value.trim();
    }
  }

  return undefined;
}

/**
 * Lê JSON com teto real de bytes (stream), sem confiar no
 * Content-Length: corpo chunked sem esse cabeçalho também é cortado.
 */
export async function readJsonBodyLimited(req: Request, maxBytes: number): Promise<unknown> {
  const declared = Number(req.headers.get('content-length') || 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new DangerError('Corpo da requisição muito grande.', 413);
  }
  if (!req.body) return null;
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new DangerError('Corpo da requisição muito grande.', 413);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (total === 0) return null;
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { merged.set(chunk, offset); offset += chunk.byteLength; }
  return JSON.parse(new TextDecoder().decode(merged));
}

export function jsonResponse(data: unknown, status: number = 200): Response {
  return Response.json(data, {
    status,
    headers: {
      'Cache-Control': 'no-store'
    }
  });
}
