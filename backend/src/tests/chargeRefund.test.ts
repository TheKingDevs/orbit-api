import { afterEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'crypto';
import type { PlanType, User } from '@models/User';
import { DangerError, InvalidParameterError, WarningError } from '@errors/index';
import { userManagerRoute } from '@routes/admin/userManager';
import { cancelJobRoute, getJobRoute, submitJobRoute } from '@routes/api/jobs';
import { userBalanceRoute } from '@routes/api/user/balance';
import { userUsageRoute } from '@routes/api/user/usage';
import { router } from '@routes/index';
import {
  failureStatusOf,
  isServerSideFailureStatus,
  refundChargeOnFailure,
  settleRequestCharge
} from '@services/chargeRefund.service';
import { clearImageGenerationCache, resetImageGenerationPacing } from '@services/imageGeneration.service';
import { JobQueue, hashOwnerKey, jobQueue } from '@services/jobQueue.service';
import { finalizeAuthenticatedRequest } from '@services/requestTrace.service';
import { CSRF_COOKIE, SESSION_COOKIE, sessionManager } from '@services/session.service';
import { runWithCacheHitTracking } from '@utils/cacheHit.util';
import { db, getDayKey, getMonthKey, type ChargeReceipt } from '@utils/db.util';

// Estorno de cota em falha do servidor/origem: a tentativa que falha
// por culpa do serviço não consome a cota do usuário, o erro do
// usuário mantém a cobrança e o contador do dia só sobe. Só memória,
// usuários descartáveis e rede mockada — nenhum serviço real.
const createdIds: string[] = [];
const originalFetch = globalThis.fetch;
const originalMinInterval = process.env.IMAGE_GEN_MIN_INTERVAL_MS;
const originalImageApiKey = process.env.IMAGE_GEN_API_KEY;
let sequence = 0;

function daysFromNow(days: number): string {
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
}

async function makeUser(overrides: Partial<User> & { plan: PlanType }): Promise<User> {
  sequence += 1;
  const id = `usr-test-refund-${sequence}-${randomUUID().slice(0, 8)}`;
  const user: User = {
    id,
    email: `${id}@example.invalid`,
    apiKey: `orb_test_refund_${sequence}_${randomUUID()}`,
    role: 'public',
    dailyRequests: 0,
    dailyQuotaUsed: 0,
    lastResetDate: getDayKey(),
    monthlyRequests: 0,
    lastMonthlyResetMonth: getMonthKey(),
    violationCount: 0,
    ...overrides
  };
  createdIds.push(user.id);
  return db.addUser(user);
}

function apiRequest(user: User, path: string, init: RequestInit = {}): Request {
  sequence += 1;
  return new Request(`http://localhost:3000${path}`, {
    ...init,
    headers: {
      'x-apikey': user.apiKey as string,
      'user-agent': `charge-refund-test-${sequence}`,
      ...(init.headers as Record<string, string> | undefined)
    }
  });
}

/**
 * Mesma liquidação que o servidor HTTP aplica ao desfecho de uma
 * requisição síncrona: estorna pelo status/cache e registra o uso.
 */
async function runSync(req: Request): Promise<{ status: number; response?: Response; error?: unknown }> {
  try {
    const { result: response, cacheHit } = await runWithCacheHitTracking(() => router(req));
    settleRequestCharge(req, response.status, cacheHit);
    finalizeAuthenticatedRequest(req, response.status);
    return { status: response.status, response };
  } catch (error) {
    const status = failureStatusOf(error);
    settleRequestCharge(req, status);
    finalizeAuthenticatedRequest(req, status);
    return { status, error };
  }
}

/** Id de faixa no formato real (22 caracteres), único por chamada. */
function trackId(): string {
  return `t${randomUUID().replaceAll('-', '').slice(0, 21)}`;
}

function mockFetch(handler: (url: string, init?: RequestInit) => Promise<Response>): void {
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) =>
    handler(String(url), init)) as unknown as typeof fetch;
}

async function pollJob(user: User, jobId: string): Promise<Record<string, unknown>> {
  const started = Date.now();
  let last: Record<string, unknown> = {};
  while (Date.now() - started < 10_000) {
    const req = apiRequest(user, `/api/jobs/${jobId}`);
    const data = (await (await getJobRoute(req, new URL(req.url))).json()) as {
      job: Record<string, unknown>;
    };
    last = data.job;
    if (last.status === 'succeeded' || last.status === 'failed' || last.status === 'cancelled') {
      return last;
    }
    // Polling espaçado: consultar rápido demais esbarra no limite
    // anti-abuso da própria conta antes de o trabalho terminar.
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return last;
}

afterEach(async () => {
  globalThis.fetch = originalFetch;
  jobQueue.resetForTests();
  clearImageGenerationCache();
  resetImageGenerationPacing();
  if (originalMinInterval === undefined) delete process.env.IMAGE_GEN_MIN_INTERVAL_MS;
  else process.env.IMAGE_GEN_MIN_INTERVAL_MS = originalMinInterval;
  if (originalImageApiKey === undefined) delete process.env.IMAGE_GEN_API_KEY;
  else process.env.IMAGE_GEN_API_KEY = originalImageApiKey;
  while (createdIds.length) {
    const id = createdIds.pop() as string;
    await db.deleteUserById(id).catch(() => false);
  }
});

describe('régua de estorno', () => {
  test('5xx e ocupação 429 são do servidor; 4xx de validação é do usuário', () => {
    for (const status of [429, 500, 502, 503, 504]) {
      expect(isServerSideFailureStatus(status)).toBe(true);
    }
    for (const status of [200, 202, 400, 401, 403, 404, 405, 410, 413, 422]) {
      expect(isServerSideFailureStatus(status)).toBe(false);
    }
    expect(failureStatusOf(new DangerError('origem recusou', 502))).toBe(502);
    expect(failureStatusOf(new WarningError('tipo incompatível', 422))).toBe(422);
    expect(failureStatusOf(new InvalidParameterError('parâmetro inválido'))).toBe(422);
    // Erro sem status conhecido é falha interna do servidor.
    expect(failureStatusOf(new Error('boom'))).toBe(500);
    expect(failureStatusOf(undefined)).toBe(500);
  });

  test('recibo estorna no máximo uma vez e sem recibo nada é inferido', async () => {
    const user = await makeUser({ plan: 'free', dailyRequests: 1, dailyQuotaUsed: 1 });
    const receipt: ChargeReceipt = { kind: 'free-quota', date: getDayKey() };
    db.refundRequest(user, receipt);
    db.refundRequest(user, receipt);
    expect(user.dailyQuotaUsed).toBe(0);
    expect(user.dailyRequests).toBe(1);

    // Sem recibo (por exemplo, já guardado por um trabalho) o plano
    // atual não autoriza inventar um estorno.
    const other = await makeUser({ plan: 'free', dailyRequests: 3, dailyQuotaUsed: 3 });
    db.refundRequest(other, undefined);
    expect(other.dailyQuotaUsed).toBe(3);
    expect(refundChargeOnFailure(other, undefined, 502)).toBe(false);
    expect(other.dailyQuotaUsed).toBe(3);
  });
});

describe('requisição síncrona', () => {
  test('nove downloads recusados pela origem não consomem cota', async () => {
    const user = await makeUser({ plan: 'free' });
    // Origem recusando este servidor: toda chamada externa volta 403
    // e o download responde a falha real (502) sem entregar nada.
    mockFetch(async () => new Response('recusado', { status: 403 }));

    for (let attempt = 1; attempt <= 9; attempt += 1) {
      const track = trackId();
      const { status } = await runSync(apiRequest(
        user,
        `/api/download/spotify?url=${encodeURIComponent(`https://open.spotify.com/track/${track}`)}`
      ));
      expect(status).toBe(502);
      // A cota volta a cada falha; o contador do dia só sobe.
      expect(user.dailyQuotaUsed).toBe(0);
      expect(user.dailyRequests).toBe(attempt);
    }

    expect(user.monthlyRequests).toBe(9);
    expect(db.getPlanBalance(user).remainingRequests).toBe(100);
    expect(db.getPlanBalance(user).dailyRemaining).toBe(100);
  });

  test('sucesso consome e repetição em cache continua sem consumir', async () => {
    const user = await makeUser({ plan: 'free' });
    const text = encodeURIComponent(`estorno cache ${randomUUID()}`);

    const first = await runSync(apiRequest(user, `/api/sticker/brat?text=${text}`));
    expect(first.status).toBe(200);
    expect(user.dailyQuotaUsed).toBe(1);
    expect(user.dailyRequests).toBe(1);
    expect(db.getPlanBalance(user).remainingRequests).toBe(99);

    const repeat = await runSync(apiRequest(user, `/api/sticker/brat?text=${text}`));
    expect(repeat.status).toBe(200);
    // Cache estorna a cota da repetição; o contador não cai.
    expect(user.dailyQuotaUsed).toBe(1);
    expect(user.dailyRequests).toBe(2);
    expect(db.getPlanBalance(user).remainingRequests).toBe(99);
  });

  test('erro de validação e tipo incompatível mantêm a cobrança', async () => {
    const user = await makeUser({ plan: 'free' });

    // Tipo inválido no Instagram: 422 depois da cobrança síncrona.
    const invalidType = await runSync(apiRequest(
      user,
      `/api/download/instagram?type=audio&url=${encodeURIComponent('https://www.instagram.com/p/abc/')}`
    ));
    expect(invalidType.status).toBe(422);
    expect(user.dailyQuotaUsed).toBe(1);
    expect(user.dailyRequests).toBe(1);

    // Link que não é de faixa: erro do usuário, cobrança mantida.
    const wrongLink = await runSync(apiRequest(
      user,
      `/api/download/spotify?url=${encodeURIComponent('https://open.spotify.com/album/abc123')}`
    ));
    expect(wrongLink.status).toBe(400);
    expect(user.dailyQuotaUsed).toBe(2);
    expect(user.dailyRequests).toBe(2);
    expect(db.getPlanBalance(user).remainingRequests).toBe(98);
  });

  test('Basic: falha do servidor devolve o crédito e o mês não cai', async () => {
    const user = await makeUser({
      plan: 'basic',
      planExpiresAt: daysFromNow(10),
      requestCredits: 10,
      creditExpiresAt: daysFromNow(10)
    });
    mockFetch(async () => new Response('recusado', { status: 403 }));
    const track = trackId();
    const { status } = await runSync(apiRequest(
      user,
      `/api/download/spotify?url=${encodeURIComponent(`https://open.spotify.com/track/${track}`)}`
    ));
    expect(status).toBe(502);
    expect(user.requestCredits).toBe(10);
    expect(user.dailyRequests).toBe(1);
    expect(user.monthlyRequests).toBe(1);
    expect(db.getPlanBalance(user).remainingRequests).toBe(10);
  });

  test('cota do dia esgotada: falha devolve o crédito pago, cota continua cheia', async () => {
    const user = await makeUser({
      plan: 'free',
      dailyRequests: 100,
      dailyQuotaUsed: 100,
      requestCredits: 3,
      creditExpiresAt: daysFromNow(5)
    });
    mockFetch(async () => new Response('recusado', { status: 403 }));
    const track = trackId();
    const { status } = await runSync(apiRequest(
      user,
      `/api/download/spotify?url=${encodeURIComponent(`https://open.spotify.com/track/${track}`)}`
    ));
    expect(status).toBe(502);
    expect(user.requestCredits).toBe(3);
    expect(user.dailyQuotaUsed).toBe(100);
    expect(user.dailyRequests).toBe(101);
    expect(db.getPlanBalance(user).remainingRequests).toBe(3);
  });

  test('saldo, uso e admin contam a mesma história depois do estorno', async () => {
    const user = await makeUser({ plan: 'free' });
    const text = encodeURIComponent(`coerencia ${randomUUID()}`);
    expect((await runSync(apiRequest(user, `/api/sticker/brat?text=${text}`))).status).toBe(200);
    mockFetch(async () => new Response('recusado', { status: 403 }));
    const track = trackId();
    expect((await runSync(apiRequest(
      user,
      `/api/download/spotify?url=${encodeURIComponent(`https://open.spotify.com/track/${track}`)}`
    ))).status).toBe(502);

    // 2 pedidos feitos, 1 de cota líquida, 99 restantes em todo lugar.
    const balance = await (await userBalanceRoute(apiRequest(user, '/api/user/balance'))).json() as
      Record<string, unknown>;
    expect(balance.dailyRequestsUsed).toBe(2);
    expect(balance.dailyQuotaUsed).toBe(1);
    expect(balance.dailyQuotaRemaining).toBe(99);
    expect(balance.remainingRequests).toBe(99);
    expect(balance.requestsUsed).toBe(2);

    const usageReq = apiRequest(user, '/api/user/usage?days=1');
    const usage = await (await userUsageRoute(usageReq, new URL(usageReq.url))).json() as {
      summary: Record<string, unknown>;
      usage: { daily: Array<{ date: string; count: number }>; totalRequests: number };
    };
    expect(usage.summary.dailyRequestsUsed).toBe(2);
    expect(usage.summary.dailyQuotaUsed).toBe(1);
    expect(usage.summary.remainingRequests).toBe(99);
    expect(usage.usage.daily).toEqual([{ date: getDayKey(), count: 2 }]);
    expect(usage.usage.totalRequests).toBe(2);

    const owner = await makeUser({ plan: 'gold', role: 'owner', planExpiresAt: daysFromNow(10) });
    const session = await sessionManager.create(owner.id);
    try {
      const adminReq = new Request('http://localhost:3000/api/admin/users', {
        headers: {
          cookie: `${SESSION_COOKIE}=${session.id}; ${CSRF_COOKIE}=${session.csrfToken}`,
          'user-agent': `charge-refund-admin-${randomUUID()}`
        }
      });
      const admin = await (await userManagerRoute(adminReq)).json() as {
        users: Array<Record<string, unknown>>;
      };
      const entry = admin.users.find((item) => item.id === user.id);
      expect(entry?.dailyRequests).toBe(2);
      expect(entry?.dailyQuotaUsed).toBe(1);
      expect(entry?.requestsUsed).toBe(2);
      expect(entry?.remainingRequests).toBe(99);
    } finally {
      await sessionManager.destroy(session.id);
    }
  });
});

describe('trabalhos', () => {
  test('trabalho de download que falha na origem estorna a cota da criação', async () => {
    const user = await makeUser({ plan: 'free' });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    mockFetch(async () => {
      await gate;
      return new Response('recusado', { status: 403 });
    });

    const track = trackId();
    const response = await submitJobRoute(apiRequest(user, '/api/jobs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'download',
        platform: 'spotify',
        url: `https://open.spotify.com/track/${track}`
      })
    }));
    expect(response.status).toBe(202);
    const data = (await response.json()) as { job: Record<string, unknown> };
    // Criação cobrou; o desfecho ainda não veio.
    expect(user.dailyQuotaUsed).toBe(1);
    expect(user.dailyRequests).toBe(1);

    release();
    const job = await pollJob(user, String(data.job.id));
    expect(job.status).toBe('failed');
    expect((job.error as Record<string, unknown>).status).toBe(502);
    // Falha do servidor/origem: cota de volta, contador intacto.
    expect(user.dailyQuotaUsed).toBe(0);
    expect(user.dailyRequests).toBe(1);
    expect(db.getPlanBalance(user).remainingRequests).toBe(100);
  });

  test('trabalho com erro do usuário na execução mantém a cobrança', async () => {
    const user = await makeUser({ plan: 'free' });
    const response = await submitJobRoute(apiRequest(user, '/api/jobs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'download',
        platform: 'spotify',
        url: 'https://open.spotify.com/album/abc123'
      })
    }));
    expect(response.status).toBe(202);
    const data = (await response.json()) as { job: Record<string, unknown> };
    const job = await pollJob(user, String(data.job.id));
    expect(job.status).toBe('failed');
    expect((job.error as Record<string, unknown>).status).toBe(400);
    expect(user.dailyQuotaUsed).toBe(1);
    expect(user.dailyRequests).toBe(1);
    expect(db.getPlanBalance(user).remainingRequests).toBe(99);
  });

  test('cancelamento mantém a cobrança e a falha do outro trabalho estorna', async () => {
    process.env.IMAGE_GEN_MIN_INTERVAL_MS = '0';
    delete process.env.IMAGE_GEN_API_KEY;
    const user = await makeUser({ plan: 'free' });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    mockFetch(async (url) => {
      if (url.includes('image.pollinations.ai') || url.includes('gen.pollinations.ai')) {
        await gate;
        return new Response('indisponível', { status: 500 });
      }
      // Tradução do prompt indisponível: gera com o texto original.
      throw new TypeError('rede indisponível');
    });

    const submitImage = async (seed: number): Promise<string> => {
      const response = await submitJobRoute(apiRequest(user, '/api/jobs', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'image', prompt: `farol estorno ${seed}`, seed })
      }));
      expect(response.status).toBe(202);
      const data = (await response.json()) as { job: Record<string, unknown> };
      return String(data.job.id);
    };

    const firstId = await submitImage(7101);
    const secondId = await submitImage(7102);
    expect(user.dailyQuotaUsed).toBe(2);
    expect(user.dailyRequests).toBe(2);

    const cancelReq = apiRequest(user, `/api/jobs/${secondId}`, { method: 'DELETE' });
    const cancelled = (await (await cancelJobRoute(cancelReq, new URL(cancelReq.url))).json()) as {
      job: Record<string, unknown>;
    };
    expect(cancelled.job.status).toBe('cancelled');
    // Cancelar não é falha do servidor: a criação continua cobrada.
    expect(user.dailyQuotaUsed).toBe(2);

    release();
    const first = await pollJob(user, firstId);
    expect(first.status).toBe('failed');
    expect((first.error as Record<string, unknown>).status).toBe(502);
    // Só a falha do servidor estornou; o cancelado segue cobrado e o
    // contador do dia continua contando os dois pedidos.
    expect(user.dailyQuotaUsed).toBe(1);
    expect(user.dailyRequests).toBe(2);
    expect(db.getPlanBalance(user).remainingRequests).toBe(99);
  });

  test('prazo vencido estorna mesmo com o executor ainda preso', async () => {
    const user = await makeUser({ plan: 'free', dailyRequests: 1, dailyQuotaUsed: 1 });
    const receipt: ChargeReceipt = { kind: 'free-quota', date: getDayKey() };
    const queue = new JobQueue({
      download: { concurrency: 1, maxQueue: 5, maxActivePerOwner: 2, timeoutMs: 50, resultTtlMs: 60_000 }
    });
    let release!: (value: unknown) => void;
    const stuck = new Promise<unknown>((resolve) => { release = resolve; });
    try {
      const view = queue.submit(
        'download',
        hashOwnerKey(`user:${user.id}`),
        () => stuck,
        undefined,
        (outcome) => {
          if (outcome.status === 'failed') {
            refundChargeOnFailure(user, receipt, outcome.errorStatus ?? 500);
          }
        }
      );
      await new Promise((resolve) => setTimeout(resolve, 150));
      const done = queue.get(view.id, hashOwnerKey(`user:${user.id}`));
      expect(done?.status).toBe('failed');
      expect(done?.error?.status).toBe(504);
      // O prazo já devolveu a cota, sem esperar o executor sair.
      expect(user.dailyQuotaUsed).toBe(0);
      expect(user.dailyRequests).toBe(1);

      // Resultado tardio é descartado e não estorna de novo.
      release({ success: true });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(queue.get(view.id, hashOwnerKey(`user:${user.id}`))?.status).toBe('failed');
      expect(user.dailyQuotaUsed).toBe(0);
    } finally {
      queue.resetForTests();
      queue.stopSweepForTests();
    }
  });
});
