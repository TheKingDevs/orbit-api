import { describe, expect, test } from 'bun:test';
import { createHeavyWorkBudget } from '@utils/heavyWork.util';
import {
  childThreadCount,
  effectiveCpuCount,
  lowPriorityArgv,
  parallelChunkCount,
  parseCfsQuota,
  parseCpuMax
} from '@utils/cpuBudget.util';

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

describe('Orçamento pesado sem bloqueio de cabeça', () => {
  test('leve que cabe passa na frente do pesado que não cabe', async () => {
    const budget = createHeavyWorkBudget(2, 8);
    const events: string[] = [];
    const longLight = budget.run(1, async () => { await sleep(120); events.push('longo'); });
    const heavy = sleep(10).then(() => budget.run(2, async () => { events.push('pesado'); }));
    const short = sleep(20).then(() => budget.run(1, async () => { events.push('curto'); }));
    await Promise.all([longLight, heavy, short]);
    // O curto usou a unidade livre em vez de esperar o pesado inteiro,
    // e o pesado entrou assim que o orçamento liberou.
    expect(events).toEqual(['curto', 'longo', 'pesado']);
    expect(budget.activeWeight).toBe(0);
    expect(budget.queuedCount).toBe(0);
  });

  test('pesado esperando há muito tempo bloqueia a passagem de leves', async () => {
    const budget = createHeavyWorkBudget(2, 8, { agingMs: 40 });
    const events: string[] = [];
    const longLight = budget.run(1, async () => { await sleep(160); events.push('longo'); });
    const heavy = sleep(10).then(() => budget.run(2, async () => { events.push('pesado'); }));
    // Chega depois do limite de idade do pesado: não pode furar a fila.
    const lateShort = sleep(90).then(() => budget.run(1, async () => { events.push('curto'); }));
    await Promise.all([longLight, heavy, lateShort]);
    expect(events).toEqual(['longo', 'pesado', 'curto']);
  });

  test('espera além do prazo responde 429 e sai da fila', async () => {
    const budget = createHeavyWorkBudget(2, 8, { maxWaitMs: 50 });
    const heavy = budget.run(2, async () => { await sleep(200); });
    await expect(budget.run(1, async () => undefined))
      .rejects.toMatchObject({ statusCode: 429 });
    expect(budget.queuedCount).toBe(0);
    await heavy;
    // Depois do 429 o orçamento continua íntegro para o próximo pedido.
    await expect(budget.run(2, async () => 'ok')).resolves.toBe('ok');
  });

  test('429 de ocupação traz tempo de espera real', async () => {
    const budget = createHeavyWorkBudget(1, 1);
    const first = budget.run(1, async () => { await sleep(60); });
    const second = budget.run(1, async () => undefined);
    const error = await budget.run(1, async () => undefined).catch(e => e);
    expect(error.statusCode).toBe(429);
    expect(error.retryAfterSeconds).toBeGreaterThanOrEqual(5);
    await Promise.all([first, second]);
  });

  test('admissão recusa já quando a espera estimada passa do prazo', async () => {
    const budget = createHeavyWorkBudget(1, 8, { maxWaitMs: 100 });
    // Três trabalhos de ~80ms ensinam a duração típica do orçamento.
    for (let i = 0; i < 3; i += 1) {
      await budget.run(1, async () => { await sleep(80); });
    }
    const running = budget.run(1, async () => { await sleep(80); });
    const queued = budget.run(1, async () => { await sleep(10); });
    const startedAt = Date.now();
    // Espera estimada (2 rodadas de ~80ms) passa do prazo de 100ms:
    // recusa imediata com 429 em vez de enfileirar para morrer nele.
    await expect(budget.run(1, async () => undefined))
      .rejects.toMatchObject({ statusCode: 429 });
    expect(Date.now() - startedAt).toBeLessThan(80);
    await Promise.all([running, queued]);
  });

  test('teto de peso nunca é excedido com passagens', async () => {
    const budget = createHeavyWorkBudget(2, 16);
    let active = 0;
    let peak = 0;
    const job = (weight: number, ms: number) => budget.run(weight, async () => {
      active += weight;
      peak = Math.max(peak, active);
      await sleep(ms);
      active -= weight;
    });
    await Promise.all([
      job(1, 90), job(2, 30), job(1, 20), job(1, 20), job(2, 20), job(1, 10)
    ]);
    expect(peak).toBeLessThanOrEqual(2);
    expect(budget.activeWeight).toBe(0);
  });
});

describe('CPU efetiva pela cota do contêiner', () => {
  test('lê a cota do cgroup v2 e do v1', () => {
    expect(parseCpuMax('10000 100000')).toBeCloseTo(0.1);
    expect(parseCpuMax('200000 100000')).toBe(2);
    expect(parseCpuMax('max 100000')).toBeUndefined();
    expect(parseCpuMax('lixo')).toBeUndefined();
    expect(parseCfsQuota('50000', '100000')).toBeCloseTo(0.5);
    expect(parseCfsQuota('-1', '100000')).toBeUndefined();
  });

  test('threads e trechos ficam dentro do teto e pelo menos 1', () => {
    expect(effectiveCpuCount()).toBeGreaterThan(0);
    expect(childThreadCount()).toBeGreaterThanOrEqual(1);
    expect(childThreadCount()).toBeLessThanOrEqual(4);
    expect(childThreadCount(2)).toBeLessThanOrEqual(2);
    expect(parallelChunkCount()).toBeGreaterThanOrEqual(1);
    expect(parallelChunkCount()).toBeLessThanOrEqual(3);
  });

  test('filho pesado roda com prioridade baixa quando há utilitário', () => {
    const argv = lowPriorityArgv(['ffmpeg', '-version']);
    if (Bun.which('nice')) {
      expect(argv[0]).toBe(Bun.which('nice'));
      expect(argv.slice(1)).toEqual(['-n', '10', 'ffmpeg', '-version']);
    } else {
      expect(argv).toEqual(['ffmpeg', '-version']);
    }
  });
});
