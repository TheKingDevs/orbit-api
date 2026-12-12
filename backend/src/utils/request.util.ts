import { InvalidParameterError, DangerError } from '@errors/index';

const SAFE_METHODS = new Set(['GET', 'POST']);

export function assertReadMethod(req: Request): void {
  if (!SAFE_METHODS.has(req.method.toUpperCase())) {
    throw new DangerError('Método não permitido. Use GET ou POST.', 405);
  }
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

  const contentType = (req.headers.get('content-type') || '').toLowerCase();

  const declaredLength = Number(req.headers.get('content-length') || 0);
  if (Number.isFinite(declaredLength) && declaredLength > 1024 * 1024) {
    throw new DangerError('Corpo da requisição muito grande.', 413);
  }

  try {
    if (contentType.startsWith('application/json')) {
      const body: any = await readJsonBodyLimited(req, 64 * 1024);

      for (const name of names) {
        if (typeof body?.[name] === 'string' && body[name].trim()) {
          return body[name].trim();
        }
      }

      return undefined;
    }

    if (contentType.startsWith('application/x-www-form-urlencoded') || contentType.startsWith('multipart/form-data')) {
      const form = await req.formData();

      for (const name of names) {
        const value = form.get(name);

        if (typeof value === 'string' && value.trim()) {
          return value.trim();
        }
      }
    }
  } catch (error: any) {
    if (error instanceof InvalidParameterError) throw error;
    throw new InvalidParameterError('Não foi possível ler os parâmetros enviados no corpo da requisição.');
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
