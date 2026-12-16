import { createHash } from 'crypto';

/**
 * Cache em memória com TTL, limite de entradas e (opcional) limite de
 * bytes — evicção FIFO da entrada mais antiga. Para resultados
 * determinísticos (mesmos parâmetros, mesmos bytes) e respostas de
 * busca repetidas. Nunca armazena erros: só o chamador decide o que
 * guardar, após sucesso.
 *
 * O teto de bytes importa em instância pequena: 100 imagens em cache
 * podem passar de 100 MB se só o número de entradas for limitado.
 */
export class TtlCache<V> {
  private readonly entries = new Map<string, { value: V; expiresAt: number; bytes: number }>();
  private totalBytes = 0;

  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries: number,
    private readonly maxBytes: number = Number.POSITIVE_INFINITY,
    private readonly sizeOf: (value: V) => number = () => 0
  ) {}

  get(key: string): V | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (Date.now() > entry.expiresAt) {
      this.deleteEntry(key);
      return undefined;
    }
    return entry.value;
  }

  set(key: string, value: V): void {
    const bytes = Math.max(0, this.sizeOf(value) || 0);
    // Valor maior que o teto inteiro não entra: guardá-lo expulsaria
    // todo o resto e ainda estouraria o orçamento de memória.
    if (bytes > this.maxBytes) return;
    this.deleteEntry(key);
    while (
      this.entries.size >= this.maxEntries
      || this.totalBytes + bytes > this.maxBytes
    ) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.deleteEntry(oldest);
    }
    this.entries.set(key, { value, expiresAt: Date.now() + this.ttlMs, bytes });
    this.totalBytes += bytes;
  }

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
  }

  get size(): number {
    return this.entries.size;
  }

  /** Bytes atualmente guardados (para testes e diagnóstico). */
  get byteSize(): number {
    return this.totalBytes;
  }

  private deleteEntry(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.totalBytes -= entry.bytes;
    this.entries.delete(key);
  }
}

/** Hash estável (SHA-256) de parâmetros normalizados, para chave de cache. */
export function hashParams(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

/** Hash SHA-256 do conteúdo, para chave de cache por arquivo. */
export function hashBytes(data: Uint8Array): string {
  return createHash('sha256')
    .update(Buffer.from(data.buffer, data.byteOffset, data.byteLength))
    .digest('hex');
}

/**
 * Deduplicação de pedidos idênticos simultâneos: enquanto um pedido
 * com a mesma chave está em andamento, os demais esperam o mesmo
 * resultado em vez de repetir o trabalho (gerar a mesma imagem duas
 * vezes, transcrever o mesmo arquivo duas vezes etc.). Erro também é
 * compartilhado entre quem esperava, mas não fica guardado: o próximo
 * pedido tenta de novo.
 */
export class InFlightDedupe<V> {
  private readonly pending = new Map<string, Promise<V>>();

  run(key: string, task: () => Promise<V>): Promise<V> {
    const existing = this.pending.get(key);
    if (existing) return existing;
    const request = (async () => task())();
    this.pending.set(key, request);
    const release = () => {
      if (this.pending.get(key) === request) this.pending.delete(key);
    };
    void request.then(release, release);
    return request;
  }

  get size(): number {
    return this.pending.size;
  }
}
