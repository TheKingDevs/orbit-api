import { afterEach, describe, expect, test } from 'bun:test';
import type { PlanType, User } from '@models/User';
import { adminUserDetailRoute } from '@routes/admin/userDetail';
import { userBalanceRoute } from '@routes/api/user/balance';
import { CSRF_COOKIE, SESSION_COOKIE, sessionManager } from '@services/session.service';
import { userUsageRoute } from '@routes/api/user/usage';
import {
  db,
  getDayKey,
  getMonthKey,
  type ChargeReceipt
} from '@utils/db.util';

// Contador do dia monotônico e coerente entre painel, saldo e uso:
// repetir pedido em cache estorna a cota (ou o crédito), nunca faz o
// contador de requests do dia cair. Só memória, usuários descartáveis.
const createdIds: string[] = [];
let sequence = 0;

function daysFromNow(days: number): string {
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
}

async function makeUser(overrides: Partial<User> & { plan: PlanType }): Promise<User> {
  sequence += 1;
  const key = `orb_test_counter_${sequence}_${Math.random().toString(36).slice(2)}`;
  const user: User = {
    id: `usr-test-counter-${sequence}`,
    email: `counter-${sequence}@example.invalid`,
    apiKey: key,
    token: key,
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

/** Cobrança + registro no histórico, como numa requisição atendida. */
function consume(user: User): ChargeReceipt | undefined {
  sequence += 1;
  const req = new Request('http://localhost:3000/api/test', {
    headers: { 'user-agent': `counter-test-${sequence}` }
  });
  db.validateUserAccess(user, `counter-test:${sequence}`, req, true);
  db.recordRequest(user.id, {
    method: 'POST',
    path: '/api/test',
    status: 200,
    timestamp: Date.now(),
    durationMs: 1
  });
  return db.takeChargeReceipt(req);
}

afterEach(async () => {
  while (createdIds.length) {
    const id = createdIds.pop() as string;
    await db.deleteUserById(id).catch(() => false);
  }
});

describe('Contador de requests do dia', () => {
  test('sequência com cache e trabalho: contador só sobe e uso acompanha', async () => {
    const user = await makeUser({ plan: 'free' });
    const seen: number[] = [user.dailyRequests];

    consume(user); seen.push(user.dailyRequests);
    // Repetição síncrona em cache: cota volta, contador não cai.
    db.refundRequest(user, consume(user)); seen.push(user.dailyRequests);
    expect(user.dailyQuotaUsed).toBe(1);
    expect(db.getPlanBalance(user).remainingRequests).toBe(99);

    // Trabalho: o painel relê na criação e de novo ao terminar em cache.
    const jobReceipt = consume(user); seen.push(user.dailyRequests);
    expect(db.getPlanBalance(user).remainingRequests).toBe(98);
    db.refundRequest(user, jobReceipt); seen.push(user.dailyRequests);
    expect(db.getPlanBalance(user).remainingRequests).toBe(99);

    consume(user); seen.push(user.dailyRequests);

    expect(seen).toEqual([0, 1, 2, 3, 3, 4]);
    expect(user.monthlyRequests).toBe(4);

    // Saldo e uso contam a mesma história do contador.
    const balanceRes = await userBalanceRoute(new Request(
      'http://localhost:3000/api/user/balance',
      { headers: { 'x-apikey': user.apiKey as string, 'user-agent': 'counter-balance' } }
    ));
    const balance = await balanceRes.json() as Record<string, unknown>;
    expect(balance.dailyRequestsUsed).toBe(4);
    expect(balance.dailyQuotaUsed).toBe(2);
    expect(balance.dailyQuotaRemaining).toBe(98);
    expect(balance.remainingRequests).toBe(98);

    const usageRes = await userUsageRoute(
      new Request('http://localhost:3000/api/user/usage?days=1', {
        headers: { 'x-apikey': user.apiKey as string, 'user-agent': 'counter-usage' }
      }),
      new URL('http://localhost:3000/api/user/usage?days=1')
    );
    const usage = await usageRes.json() as {
      summary: Record<string, unknown>;
      usage: { daily: Array<{ date: string; count: number }>; totalRequests: number };
    };
    expect(usage.summary.dailyRequestsUsed).toBe(4);
    expect(usage.summary.dailyQuotaUsed).toBe(2);
    expect(usage.usage.daily).toEqual([{ date: getDayKey(), count: 4 }]);
    expect(usage.usage.totalRequests).toBe(4);
  });

  test('100ª request em cache devolve a cota, sem criar crédito', async () => {
    const user = await makeUser({ plan: 'free', dailyRequests: 99, dailyQuotaUsed: 99 });
    db.refundRequest(user, consume(user));
    expect(user.dailyRequests).toBe(100);
    expect(user.dailyQuotaUsed).toBe(99);
    expect(user.requestCredits).toBe(0);
    expect(db.getPlanBalance(user).remainingRequests).toBe(1);
  });

  test('cota esgotada: cache devolve o crédito pago, cota continua cheia', async () => {
    const user = await makeUser({
      plan: 'free',
      dailyRequests: 100,
      dailyQuotaUsed: 100,
      requestCredits: 3,
      creditExpiresAt: daysFromNow(5)
    });
    const receipt = consume(user);
    expect(user.requestCredits).toBe(2);
    db.refundRequest(user, receipt);
    expect(user.dailyRequests).toBe(101);
    expect(user.dailyQuotaUsed).toBe(100);
    expect(user.requestCredits).toBe(3);
    expect(db.getPlanBalance(user).remainingRequests).toBe(3);
  });

  test('Basic: cache devolve crédito e o mês não cai; Gold não estorna estatística', async () => {
    const basic = await makeUser({
      plan: 'basic',
      planExpiresAt: daysFromNow(10),
      requestCredits: 10,
      creditExpiresAt: daysFromNow(10)
    });
    db.refundRequest(basic, consume(basic));
    expect(basic.requestCredits).toBe(10);
    expect(basic.dailyRequests).toBe(1);
    expect(basic.monthlyRequests).toBe(1);

    const gold = await makeUser({ plan: 'gold', planExpiresAt: daysFromNow(10) });
    db.refundRequest(gold, consume(gold));
    expect(gold.dailyRequests).toBe(1);
    expect(gold.monthlyRequests).toBe(1);
  });

  test('estorno tardio de janela anterior não cria folga no dia atual', async () => {
    const user = await makeUser({ plan: 'free', dailyRequests: 5, dailyQuotaUsed: 5 });
    db.refundRequest(user, { kind: 'free-quota', date: '2000-01-01' });
    expect(user.dailyQuotaUsed).toBe(5);
    expect(user.dailyRequests).toBe(5);
  });

  test('registro antigo sem dailyQuotaUsed deriva a cota do contador', async () => {
    const partial = await makeUser({ plan: 'free', dailyRequests: 30, dailyQuotaUsed: undefined });
    expect(partial.dailyQuotaUsed).toBe(30);
    expect(db.getPlanBalance(partial).remainingRequests).toBe(70);

    const exhausted = await makeUser({ plan: 'free', dailyRequests: 150, dailyQuotaUsed: undefined });
    expect(exhausted.dailyQuotaUsed).toBe(100);
    expect(db.getPlanBalance(exhausted).remainingRequests).toBe(0);
  });

  test('janela do dia e do mês é a de São Paulo, não UTC', () => {
    // 22:30 em São Paulo ainda é o mesmo dia local (01:30 UTC seguinte).
    expect(getDayKey(new Date('2026-12-19T01:30:00.000Z'))).toBe('2026-12-18');
    expect(getDayKey(new Date('2026-12-19T03:00:00.000Z'))).toBe('2026-12-19');
    expect(getMonthKey(new Date('2027-01-01T02:00:00.000Z'))).toBe('2026-12');
  });

  test('liberação pelo painel zera contador e cota juntos', async () => {
    const owner = await makeUser({ plan: 'gold', role: 'owner', planExpiresAt: daysFromNow(10) });
    const target = await makeUser({ plan: 'free', dailyRequests: 100, dailyQuotaUsed: 100 });
    expect(db.getPlanBalance(target).remainingRequests).toBe(0);

    const session = await sessionManager.create(owner.id);
    try {
      const request = new Request(`http://localhost/api/admin/users/${target.id}`, {
        method: 'PATCH',
        headers: {
          cookie: `${SESSION_COOKIE}=${session.id}; ${CSRF_COOKIE}=${session.csrfToken}`,
          'x-csrf-token': session.csrfToken,
          'content-type': 'application/json'
        },
        body: JSON.stringify({ dailyRequests: 0 })
      });
      const response = await adminUserDetailRoute(request, new URL(request.url));
      expect(response.status).toBe(200);
      const data = await response.json() as { user: Record<string, unknown> };
      expect(data.user.dailyRequests).toBe(0);
      expect(data.user.dailyQuotaUsed).toBe(0);
      expect(data.user.remainingRequests).toBe(100);

      const invalid = new Request(`http://localhost/api/admin/users/${target.id}`, {
        method: 'PATCH',
        headers: {
          cookie: `${SESSION_COOKIE}=${session.id}; ${CSRF_COOKIE}=${session.csrfToken}`,
          'x-csrf-token': session.csrfToken,
          'content-type': 'application/json'
        },
        body: JSON.stringify({ dailyQuotaUsed: -1 })
      });
      await expect(
        adminUserDetailRoute(invalid, new URL(invalid.url))
      ).rejects.toThrow('Valor inválido para dailyQuotaUsed.');
    } finally {
      await sessionManager.destroy(session.id);
    }
  });

  test('virada da janela zera contador e cota juntos', async () => {
    const user = await makeUser({
      plan: 'free',
      dailyRequests: 42,
      dailyQuotaUsed: 40,
      lastResetDate: '2000-01-01'
    });
    db.refreshUserPlan(user);
    expect(user.dailyRequests).toBe(0);
    expect(user.dailyQuotaUsed).toBe(0);
    expect(user.lastResetDate).toBe(getDayKey());
  });
});
