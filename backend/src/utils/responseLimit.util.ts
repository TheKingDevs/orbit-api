/**
 * Lê o corpo de uma resposta como stream com teto de bytes: aborta a
 * leitura assim que o total ultrapassar `maxBytes`, em vez de carregar
 * o corpo inteiro na memória sem limite.
 */
export async function readBodyWithLimit(response: Response, maxBytes: number): Promise<Uint8Array> {
  const declared = Number(response.headers.get('content-length') || 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`A resposta excede o limite permitido de ${Math.floor(maxBytes / (1024 * 1024))} MB.`);
  }

  if (!response.body) {
    const buffer = new Uint8Array(await response.arrayBuffer());
    if (buffer.byteLength > maxBytes) {
      throw new Error(`A resposta excede o limite permitido de ${Math.floor(maxBytes / (1024 * 1024))} MB.`);
    }
    return buffer;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error(`A resposta excede o limite permitido de ${Math.floor(maxBytes / (1024 * 1024))} MB.`);
      }
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

export async function readTextWithLimit(response: Response, maxBytes: number): Promise<string> {
  const bytes = await readBodyWithLimit(response, maxBytes);
  return new TextDecoder().decode(bytes);
}

/** Lê JSON de uma resposta externa com teto de bytes; inválido vira null. */
export async function readJsonWithLimit(response: Response, maxBytes: number): Promise<unknown> {
  const text = await readTextWithLimit(response, maxBytes);
  if (!text.trim()) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}
