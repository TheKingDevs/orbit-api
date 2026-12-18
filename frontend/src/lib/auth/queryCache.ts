interface CacheEntry<T> {
  data: T;
  updatedAt: number;
}

const MAX_ENTRIES = 100;
const cache = new Map<string, CacheEntry<unknown>>();
const inflight = new Map<string, Promise<unknown>>();

export interface CachedQuery<T> {
  data: T;
  fresh: boolean;
}

export function peekQuery<T>(key: string, ttlMs: number): CachedQuery<T> | null {
  const entry = cache.get(key);

  if (!entry) return null;

  return {
    data: entry.data as T,
    fresh: Date.now() - entry.updatedAt < ttlMs
  };
}

export function fetchQuery<T>(
  key: string,
  fetcher: () => Promise<T>,
  ttlMs: number
): Promise<T> {
  const cached = cache.get(key);

  if (cached && Date.now() - cached.updatedAt < ttlMs) {
    return Promise.resolve(cached.data as T);
  }

  const pending = inflight.get(key);
  if (pending) return pending as Promise<T>;

  const request = fetcher()
    .then((data) => {
      setQuery(key, data);
      return data;
    })
    .finally(() => {
      if (inflight.get(key) === request) inflight.delete(key);
    });

  inflight.set(key, request);

  return request;
}

/** Descarta entradas por prefixo (ex.: uso após execução que consome). */
export function invalidateQueryPrefix(prefix: string): void {
  for (const key of cache.keys()) {
    if (key.startsWith(prefix)) cache.delete(key);
  }
  for (const key of inflight.keys()) {
    if (key.startsWith(prefix)) inflight.delete(key);
  }
}

/** Grava um valor já conhecido no cache (ex.: resposta de uma mutação). */
export function setQuery<T>(key: string, data: T): void {
  cache.delete(key);
  cache.set(key, { data, updatedAt: Date.now() });

  while (cache.size > MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

export function invalidateQuery(key: string): void {
  cache.delete(key);
  inflight.delete(key);
}

export function clearQueryCache(): void {
  cache.clear();
  inflight.clear();
}
