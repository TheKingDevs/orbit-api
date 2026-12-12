import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'crypto';
import { JobQueue, hashOwnerKey } from '@services/jobQueue.service';

function owner(seed: string): string {
  return hashOwnerKey(`test-owner-${seed}`);
}

function deferred<T = unknown>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function assertNoProgressFields(value: unknown): void {
  const forbidden = new Set(['progress', 'percent', 'eta']);
  const visit = (node: unknown): void => {
    if (node && typeof node === 'object') {
      for (const [key, child] of Object.entries(node as Record<string, unknown>)) {
        expect(forbidden.has(key.toLowerCase())).toBe(false);
        visit(child);
      }
    }
  };
  visit(value);
  const json = JSON.stringify(value);
  for (const field of forbidden) expect(json.includes(`"${field}"`)).toBe(false);
}

const queues: JobQueue[] = [];

function makeQueue(overrides?: ConstructorParameters<typeof JobQueue>[0]): JobQueue {
  const queue = new JobQueue(overrides);
  queues.push(queue);
  return queue;
}

afterEach(() => {
  for (const queue of queues.splice(0)) {
    queue.resetForTests();
    queue.stopSweepForTests();
  }
});

describe('fila de trabalhos (núcleo)', () => {
  test('10 submits simultâneos: posição só de quem está na fila', async () => {
    const queue = makeQueue();
    const gate = deferred();
    const views = Array.from({ length: 10 }, (_, i) =>
      queue.submit('image-generation', owner(`pos-${i}`), () => gate.promise)
    );
    // Quem já executa não tem posição de fila; os demais são 1..9.
    expect(views[0].queuePosition).toBeNull();
    const positions = views.slice(1).map((view) => view.queuePosition).sort((a, b) => (a ?? 0) - (b ?? 0));
    expect(positions).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(new Set(views.map((view) => view.id)).size).toBe(10);
    expect(views[0].status).toBe('running');
    expect(views.slice(1).every((view) => view.status === 'queued')).toBe(true);
    gate.resolve('ok');
    await sleep(50);
  });

  test('submit responde em menos de 200ms com o worker ocupado', async () => {
    const queue = makeQueue();
    const gate = deferred();
    queue.submit('image-generation', owner('busy-1'), () => gate.promise);
    const started = Date.now();
    queue.submit('image-generation', owner('busy-2'), () => Promise.resolve('ok'));
    expect(Date.now() - started).toBeLessThan(200);
    gate.resolve('ok');
    await sleep(50);
  });

  test('fila cheia devolve 429 com Retry-After real', async () => {
    const queue = makeQueue({
      'image-generation': { concurrency: 1, maxQueue: 2, maxActivePerOwner: 10, timeoutMs: 60_000, resultTtlMs: 60_000 }
    });
    const gate = deferred();
    const block = () => gate.promise;
    queue.submit('image-generation', owner('full-1'), block);
    queue.submit('image-generation', owner('full-2'), block);
    queue.submit('image-generation', owner('full-3'), block);
    let caught: unknown;
    try {
      queue.submit('image-generation', owner('full-4'), block);
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({ statusCode: 429 });
    expect(typeof (caught as { retryAfterSeconds: unknown }).retryAfterSeconds).toBe('number');
    expect((caught as { retryAfterSeconds: number }).retryAfterSeconds).toBeGreaterThan(0);
    gate.resolve('ok');
    await sleep(50);
  });

  test('máximo de 2 trabalhos ativos por dono por tipo', () => {
    const queue = makeQueue();
    const block = () => new Promise(() => undefined);
    const sameOwner = owner('limit-1');
    queue.submit('image-generation', sameOwner, block);
    queue.submit('image-generation', sameOwner, block);
    expect(() => queue.submit('image-generation', sameOwner, block)).toThrow();
    // Outro dono não é afetado.
    expect(() => queue.submit('image-generation', owner('limit-2'), block)).not.toThrow();
    // Outro tipo também não é afetado.
    expect(() => queue.submit('download', sameOwner, block)).not.toThrow();
  });

  test('isolamento por dono: outro dono não vê o trabalho', async () => {
    const queue = makeQueue();
    const view = queue.submit('image-generation', owner('owner-a'), () => Promise.resolve('ok'));
    expect(queue.get(view.id, owner('owner-b'))).toBeUndefined();
    expect(queue.get(view.id, owner('owner-a'))?.id).toBe(view.id);
    expect(queue.cancel(view.id, owner('owner-b'))).toBeUndefined();
    await sleep(50);
  });

  test('respostas não contêm nenhum campo de progresso inventado', async () => {
    const queue = makeQueue();
    const view = queue.submit('image-generation', owner('nofake'), () => Promise.resolve({ imageUrl: 'http://x/y.jpg' }));
    assertNoProgressFields(view);
    await sleep(50);
    const done = queue.get(view.id, owner('nofake'));
    assertNoProgressFields(done);
    expect(done?.status).toBe('succeeded');
    expect(done?.result).toEqual({ imageUrl: 'http://x/y.jpg' });
  });

  test('downloads rodam no máximo 3 workers simultâneos', async () => {
    const queue = makeQueue();
    let concurrent = 0;
    let maxConcurrent = 0;
    const gates = Array.from({ length: 6 }, () => deferred<string>());
    gates.forEach((gate, i) => {
      queue.submit('download', owner(`dl-${i}`), async () => {
        concurrent += 1;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        try {
          return await gate.promise;
        } finally {
          concurrent -= 1;
        }
      });
    });
    await sleep(50);
    expect(maxConcurrent).toBe(3);
    expect(concurrent).toBe(3);
    gates.forEach((gate) => gate.resolve('ok'));
    await sleep(50);
    expect(maxConcurrent).toBe(3);
  });

  test('cancelamento de trabalho na fila e em execução', async () => {
    const queue = makeQueue();
    const gate = deferred();
    const running = queue.submit(
      'image-generation',
      owner('cancel-run'),
      ({ signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(Object.assign(new Error('abortado'), { name: 'AbortError' })));
        })
    );
    const queued = queue.submit('image-generation', owner('cancel-queue'), () => gate.promise);
    expect(queue.cancel(queued.id, owner('cancel-queue'))?.status).toBe('cancelled');
    expect(queue.get(queued.id, owner('cancel-queue'))?.status).toBe('cancelled');
    expect(queue.get(queued.id, owner('cancel-queue'))?.result).toBeUndefined();
    // Cancelar em execução já responde o estado real: cancelled.
    expect(queue.cancel(running.id, owner('cancel-run'))?.status).toBe('cancelled');
    await sleep(50);
    expect(queue.get(running.id, owner('cancel-run'))?.status).toBe('cancelled');
    gate.resolve('ok');
    await sleep(20);
  });

  test('trabalho que excede o tempo limite falha com 504 real', async () => {
    const queue = makeQueue({
      'image-generation': { concurrency: 1, maxQueue: 10, maxActivePerOwner: 2, timeoutMs: 50, resultTtlMs: 60_000 }
    });
    const view = queue.submit('image-generation', owner('timeout'), () => new Promise(() => undefined));
    await sleep(150);
    const done = queue.get(view.id, owner('timeout'));
    expect(done?.status).toBe('failed');
    expect(done?.error).toEqual({ message: 'O trabalho excedeu o tempo limite.', status: 504 });
    expect(done?.result).toBeUndefined();
  });

  test('erro do executor vira failed sem expor detalhe interno', async () => {
    const queue = makeQueue();
    const view = queue.submit('image-generation', owner('fail'), () => {
      throw new Error('origem indisponível');
    });
    await sleep(50);
    const done = queue.get(view.id, owner('fail'));
    expect(done?.status).toBe('failed');
    expect(done?.error?.message).toBe('Falha ao executar o trabalho.');
  });

  test('resultado expira após o TTL e some na limpeza', async () => {
    const queue = makeQueue({
      'image-generation': { concurrency: 1, maxQueue: 10, maxActivePerOwner: 2, timeoutMs: 60_000, resultTtlMs: 50 }
    });
    const view = queue.submit('image-generation', owner('ttl'), () => Promise.resolve('ok'));
    await sleep(20);
    expect(queue.get(view.id, owner('ttl'))?.status).toBe('succeeded');
    await sleep(80);
    const expired = queue.get(view.id, owner('ttl'));
    expect(expired?.status).toBe('expired');
    expect(expired?.result).toBeUndefined();
    queue.sweepNow();
    expect(queue.get(view.id, owner('ttl'))).toBeUndefined();
  });

  test('hash do dono nunca expõe o identificador', () => {
    const hash = hashOwnerKey('orb_segredo');
    expect(hash).not.toContain('orb_segredo');
    expect(hash).toBe(createHash('sha256').update('orb_segredo').digest('hex'));
  });
});

describe('fila de trabalhos (lista por dono)', () => {
  test('list devolve só os trabalhos do dono, mais recentes primeiro, respeitando o limite', async () => {
    const queue = makeQueue();
    const first = queue.submit('image-generation', owner('list-a'), () => Promise.resolve('a1'));
    const second = queue.submit('download', owner('list-a'), () => Promise.resolve('a2'));
    queue.submit('image-generation', owner('list-b'), () => Promise.resolve('b1'));
    await sleep(50);
    const listed = queue.list(owner('list-a'), 50);
    expect(listed.map((job) => job.id)).toEqual([second.id, first.id]);
    expect(listed.every((job) => job.status === 'succeeded')).toBe(true);
    assertNoProgressFields(listed);
    expect(queue.list(owner('list-a'), 1).map((job) => job.id)).toEqual([second.id]);
    expect(queue.list(owner('list-c'), 50)).toEqual([]);
  });

  test('assertCanSubmit barra dono no máximo e fila cheia sem enfileirar', async () => {
    const queue = makeQueue({
      'image-generation': { concurrency: 1, maxQueue: 1, maxActivePerOwner: 1, timeoutMs: 60_000, resultTtlMs: 60_000 }
    });
    const gate = deferred();
    queue.submit('image-generation', owner('cap-a'), () => gate.promise);
    expect(() => queue.assertCanSubmit('image-generation', owner('cap-a'))).toThrow();
    expect(() => queue.assertCanSubmit('image-generation', owner('cap-b'))).not.toThrow();
    queue.submit('image-generation', owner('cap-b'), () => gate.promise);
    // Fila cheia (1 em execução + 1 na fila): terceiro dono também é barrado.
    expect(() => queue.assertCanSubmit('image-generation', owner('cap-c'))).toThrow();
    expect(queue.list(owner('cap-c'), 50)).toEqual([]);
    gate.resolve('ok');
    await sleep(50);
  });
});
