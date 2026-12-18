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
  // Com tamanho declarado, aloca o destino uma vez e copia cada
  // trecho direto nele: guardar todos os trechos e depois juntar
  // mantinha o corpo duas vezes na memória no pico.
  const preallocated = Number.isFinite(declared) && declared > 0
    ? new Uint8Array(declared)
    : undefined;
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (total + value.byteLength > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error(`A resposta excede o limite permitido de ${Math.floor(maxBytes / (1024 * 1024))} MB.`);
      }
      if (preallocated && total < preallocated.byteLength) {
        const fits = Math.min(value.byteLength, preallocated.byteLength - total);
        preallocated.set(value.subarray(0, fits), total);
        if (fits < value.byteLength) chunks.push(value.subarray(fits));
      } else {
        chunks.push(value);
      }
      total += value.byteLength;
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  }

  if (preallocated && chunks.length === 0) {
    return total === preallocated.byteLength ? preallocated : preallocated.subarray(0, total);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  if (preallocated) {
    const headBytes = Math.min(preallocated.byteLength, total);
    merged.set(preallocated.subarray(0, headBytes), 0);
    offset = headBytes;
  }
  // Trechos guardados são só o excedente além do tamanho declarado.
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
