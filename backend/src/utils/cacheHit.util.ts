import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Hit integral de cache não consome cota: os serviços marcam aqui
 * quando a resposta veio pronta do cache, e quem cobrou a requisição
 * estorna. O contexto acompanha a requisição (ou o trabalho), sem
 * estado global que misture usuários concorrentes.
 */
const storage = new AsyncLocalStorage<{ hit: boolean }>();

export async function runWithCacheHitTracking<T>(
  run: () => Promise<T>
): Promise<{ result: T; cacheHit: boolean }> {
  const context = { hit: false };
  const result = await storage.run(context, run);
  return { result, cacheHit: context.hit };
}

export function markCacheHit(): void {
  const context = storage.getStore();
  if (context) context.hit = true;
}
