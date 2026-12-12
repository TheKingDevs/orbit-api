import { createHash } from 'crypto';

/**
 * Cache em memória com TTL e limite de entradas (evicção FIFO da mais
 * antiga). Para resultados determinísticos (mesmos parâmetros, mesmos
 * bytes) e respostas de busca repetidas. Nunca armazena erros: só o
 * chamador decide o que guardar, após sucesso.
 */
export class TtlCache<V> {
  private readonly entries = new Map<string, { value: V; expiresAt: number }>();

  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries: number
  ) {}

  get(key: string): V | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (Date.now() > entry.expiresAt) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key: string, value: V): void {
    if (this.entries.has(key)) this.entries.delete(key);
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    this.entries.set(key, { value, expiresAt: Date.now() + this.ttlMs });
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}

/** Hash estável (SHA-256) de parâmetros normalizados, para chave de cache. */
export function hashParams(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
