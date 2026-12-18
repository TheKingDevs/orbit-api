import { afterEach, describe, expect, test } from 'bun:test';
import type { PlanType, User } from '@models/User';
import { userBalanceRoute } from '@routes/api/user/balance';
import { db, MAX_REQUEST_CREDITS, getDayKey, getMonthKey } from '@utils/db.util';

// Testes só em memória, com usuários descartáveis e sem pagamento real:
// a ativação é chamada direto com identificadores de pedido fictícios.
const createdIds: string[] = [];
let sequence = 0;

function daysFromNow(days: number): string {
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
}

async function makeUser(overrides: Partial<User> & { plan: PlanType }): Promise<User> {
  sequence += 1;
  const key = `orb_test_credits_${sequence}_${Math.random().toString(36).slice(2)}`;
  const user: User = {
    id: `usr-test-credits-${sequence}`,
    email: `credits-${sequence}@example.invalid`,
    apiKey: key,
    token: key,
    role: 'public',
    dailyRequests: 0,
    lastResetDate: getDayKey(),
    monthlyRequests: 0,
    lastMonthlyResetMonth: getMonthKey(),
    violationCount: 0,
    ...overrides
  };
  createdIds.push(user.id);
  return db.addUser(user);
}

function consume(user: User): User {
  sequence += 1;
  const req = new Request('http://localhost:3000/api/test', {
    headers: { 'user-agent': `credits-test-${sequence}` }
  });
  return db.validateUserAccess(user, `credits-test:${sequence}`, req, true);
}

afterEach(async () => {
  while (createdIds.length) {
    const id = createdIds.pop() as string;
    await db.deleteUserById(id).catch(() => false);
  }
});

describe('Saldo pago acumulativo', () => {
  test('migração: Basic antigo recebe o restante do ciclo; Free e Gold começam com 0', async () => {
    const planExpiresAt = daysFromNow(10);
    const basic = await makeUser({ plan: 'basic', monthlyRequests: 1450, planExpiresAt });
    expect(basic.requestCredits).toBe(50);
    expect(basic.creditExpiresAt).toBe(planExpiresAt);

    const exhausted = await makeUser({ plan: 'basic', monthlyRequests: 2000, planExpiresAt });
    expect(exhausted.requestCredits).toBe(0);

    const free = await makeUser({ plan: 'free', monthlyRequests: 1450 });
    expect(free.requestCredits).toBe(0);

    const gold = await makeUser({ plan: 'gold', monthlyRequests: 1450, planExpiresAt });
    expect(gold.requestCredits).toBe(0);
  });

  test('renovar Basic com 50 restantes soma para 1.550 e estende a validade', async () => {
    const planExpiresAt = daysFromNow(10);
    const user = await makeUser({ plan: 'basic', monthlyRequests: 1450, planExpiresAt });
    expect(user.requestCredits).toBe(50);

    await db.activatePaidPlanFromOrder(user.id, 'basic', 'order-renew-1');

    expect(user.plan).toBe('basic');
    expect(user.requestCredits).toBe(1550);
    expect(db.getPlanBalance(user).remainingRequests).toBe(1550);
    // Validade estendida um mês a partir do vencimento vigente, e o
    // saldo acompanha: o restante antigo não expira antes do novo ciclo.
    expect(Date.parse(user.planExpiresAt as string)).toBeGreaterThan(Date.parse(planExpiresAt) + 25 * 86400000);
    expect(user.creditExpiresAt).toBe(user.planExpiresAt);
    // Estatística do mês não é zerada pela compra.
    expect(user.monthlyRequests).toBe(1450);
  });

  test('mesmo pedido nunca soma duas vezes, nem em chamadas simultâneas', async () => {
    const user = await makeUser({
      plan: 'basic', monthlyRequests: 1450, planExpiresAt: daysFromNow(10)
    });
    await Promise.all([
      db.activatePaidPlanFromOrder(user.id, 'basic', 'order-same'),
      db.activatePaidPlanFromOrder(user.id, 'basic', 'order-same'),
      db.activatePaidPlanFromOrder(user.id, 'basic', 'order-same')
    ]);
    await db.activatePaidPlanFromOrder(user.id, 'basic', 'order-same');
    expect(user.requestCredits).toBe(1550);
  });

  test('pedidos distintos simultâneos somam cada um uma vez', async () => {
    const user = await makeUser({ plan: 'free' });
    await Promise.all([
      db.activatePaidPlanFromOrder(user.id, 'basic', 'order-a'),
      db.activatePaidPlanFromOrder(user.id, 'basic', 'order-b')
    ]);
    expect(user.plan).toBe('basic');
    expect(user.requestCredits).toBe(3000);
  });

  test('Free -> Basic concede 1.500 e o consumo debita do saldo', async () => {
    const user = await makeUser({ plan: 'free', dailyRequests: 100 });
    await db.activatePaidPlanFromOrder(user.id, 'basic', 'order-free-basic');
    expect(user.requestCredits).toBe(1500);
    consume(user); consume(user); consume(user);
    expect(user.requestCredits).toBe(1497);
  });

  test('Basic -> Gold preserva o saldo congelado; Gold não consome; ao expirar, saldo volta a ser usável', async () => {
    const user = await makeUser({
      plan: 'basic', monthlyRequests: 1450, planExpiresAt: daysFromNow(10)
    });
    expect(user.requestCredits).toBe(50);

    await db.activatePaidPlanFromOrder(user.id, 'gold', 'order-gold-1');
    expect(user.plan).toBe('gold');
    expect(user.requestCredits).toBe(50);
    // Relógio congelado: o saldo vence depois do fim do Gold.
    expect(Date.parse(user.creditExpiresAt as string)).toBeGreaterThan(Date.parse(user.planExpiresAt as string));
    expect(db.getPlanBalance(user).remainingRequests).toBeNull();

    for (let i = 0; i < 5; i++) consume(user);
    expect(user.requestCredits).toBe(50);

    // Simula o fim do Gold mantendo a validade futura do saldo.
    user.planExpiresAt = daysFromNow(-1);
    user.dailyRequests = 100;
    user.dailyQuotaUsed = 100;
    db.refreshUserPlan(user);
    expect(user.plan).toBe('free');
    expect(user.requestCredits).toBe(50);
    consume(user);
    expect(user.requestCredits).toBe(49);
  });

  test('comprar Basic já estando Gold não rebaixa nem estende o Gold; soma créditos', async () => {
    const planExpiresAt = daysFromNow(20);
    const user = await makeUser({
      plan: 'gold', planExpiresAt, requestCredits: 50, creditExpiresAt: daysFromNow(30)
    });
    await db.activatePaidPlanFromOrder(user.id, 'basic', 'order-basic-while-gold');
    expect(user.plan).toBe('gold');
    expect(user.planExpiresAt).toBe(planExpiresAt);
    expect(user.requestCredits).toBe(1550);
    expect(Date.parse(user.creditExpiresAt as string)).toBeGreaterThan(Date.parse(planExpiresAt));
  });

  test('saldo vencido zera; plano Basic vencido volta ao Free sem saldo', async () => {
    const free = await makeUser({
      plan: 'free', dailyRequests: 100, requestCredits: 10, creditExpiresAt: daysFromNow(-1)
    });
    db.refreshUserPlan(free);
    expect(free.requestCredits).toBe(0);
    expect(() => consume(free)).toThrow('Você usou as 100 requisições de hoje do plano Free');

    const basic = await makeUser({
      plan: 'basic', monthlyRequests: 10,
      planExpiresAt: daysFromNow(-1), requestCredits: 1490, creditExpiresAt: daysFromNow(-1)
    });
    db.refreshUserPlan(basic);
    expect(basic.plan).toBe('free');
    expect(basic.requestCredits).toBe(0);

    // Renovar depois do vencimento não ressuscita saldo antigo.
    await db.activatePaidPlanFromOrder(basic.id, 'basic', 'order-after-expiry');
    expect(basic.requestCredits).toBe(1500);
  });

  test('consumo após a soma até esgotar, com erro real sem saldo', async () => {
    const user = await makeUser({
      plan: 'basic', planExpiresAt: daysFromNow(10),
      requestCredits: 2, creditExpiresAt: daysFromNow(10)
    });
    consume(user); consume(user);
    expect(user.requestCredits).toBe(0);
    expect(() => consume(user)).toThrow('Seu saldo de requisições acabou');
    expect(user.requestCredits).toBe(0);
  });

  test('Free usa a cota diária antes do saldo pago', async () => {
    const user = await makeUser({
      plan: 'free', dailyRequests: 99, requestCredits: 3, creditExpiresAt: daysFromNow(5)
    });
    consume(user);
    expect(user.dailyRequests).toBe(100);
    expect(user.requestCredits).toBe(3);
    consume(user);
    expect(user.requestCredits).toBe(2);
    expect(db.getPlanBalance(user).remainingRequests).toBe(2);
  });

  test('concorrência: saldo exato não é gasto duas vezes', async () => {
    const user = await makeUser({
      plan: 'basic', planExpiresAt: daysFromNow(10),
      requestCredits: 5, creditExpiresAt: daysFromNow(10)
    });
    const req = new Request('http://localhost:3000/api/test', {
      headers: { 'user-agent': 'credits-concurrency' }
    });
    const attempts = await Promise.allSettled(
      Array.from({ length: 12 }, async () =>
        db.validateUserAccess(user, `credits-concurrency:${user.id}`, req, true))
    );
    expect(attempts.filter(a => a.status === 'fulfilled')).toHaveLength(5);
    expect(attempts.filter(a => a.status === 'rejected')).toHaveLength(7);
    expect(user.requestCredits).toBe(0);
  });

  test('teto anti-abuso limita o acúmulo', async () => {
    const user = await makeUser({
      plan: 'basic', planExpiresAt: daysFromNow(10),
      requestCredits: MAX_REQUEST_CREDITS - 100, creditExpiresAt: daysFromNow(10)
    });
    await db.activatePaidPlanFromOrder(user.id, 'basic', 'order-cap');
    expect(user.requestCredits).toBe(MAX_REQUEST_CREDITS);
  });

  test('virada de mês zera só a estatística, nunca recarrega o saldo', async () => {
    const user = await makeUser({
      plan: 'basic', monthlyRequests: 1490, lastMonthlyResetMonth: '2000-01',
      planExpiresAt: daysFromNow(10), requestCredits: 10, creditExpiresAt: daysFromNow(10)
    });
    db.refreshUserPlan(user);
    expect(user.monthlyRequests).toBe(0);
    expect(user.requestCredits).toBe(10);
  });

  test('mudança manual: entrar no Basic concede uma vez; repetir Basic não farma crédito', async () => {
    const user = await makeUser({ plan: 'free' });
    await db.applyPlanChange(user, 'basic');
    expect(user.requestCredits).toBe(1500);
    await db.applyPlanChange(user, 'basic');
    await db.applyPlanChange(user, 'basic');
    expect(user.requestCredits).toBe(1500);

    await db.applyPlanChange(user, 'gold');
    expect(user.requestCredits).toBe(1500);
    const creditExpiry = user.creditExpiresAt;
    await db.applyPlanChange(user, 'gold');
    expect(user.requestCredits).toBe(1500);
    expect(user.creditExpiresAt).toBe(creditExpiry);

    // Downgrade manual não confisca saldo pago.
    await db.applyPlanChange(user, 'free');
    expect(user.plan).toBe('free');
    expect(user.requestCredits).toBe(1500);
    user.dailyRequests = 100;
    user.dailyQuotaUsed = 100;
    consume(user);
    expect(user.requestCredits).toBe(1499);
  });

  test('mudança manual com validade no passado não concede créditos', async () => {
    const user = await makeUser({ plan: 'free' });
    await db.applyPlanChange(user, 'basic', { planExpiresAt: daysFromNow(-1) });
    expect(user.requestCredits).toBe(0);
    expect(user.plan).toBe('free');
  });

  test('endpoint de saldo expõe créditos e restante correto por plano', async () => {
    const basic = await makeUser({
      plan: 'basic', monthlyRequests: 1450, planExpiresAt: daysFromNow(10)
    });
    await db.activatePaidPlanFromOrder(basic.id, 'basic', 'order-balance');
    const basicRes = await userBalanceRoute(new Request('http://localhost:3000/api/user/balance', {
      headers: { 'x-apikey': basic.apiKey as string, 'user-agent': 'balance-basic' }
    }));
    const basicData = await basicRes.json() as Record<string, unknown>;
    expect(basicData.requestCredits).toBe(1550);
    expect(basicData.remainingRequests).toBe(1550);
    expect(basicData.creditExpiresAt).toBe(basic.creditExpiresAt);
    expect(basicData.limit).toBe(1500);

    const free = await makeUser({
      plan: 'free', dailyRequests: 30, requestCredits: 20, creditExpiresAt: daysFromNow(5)
    });
    const freeRes = await userBalanceRoute(new Request('http://localhost:3000/api/user/balance', {
      headers: { 'x-apikey': free.apiKey as string, 'user-agent': 'balance-free' }
    }));
    const freeData = await freeRes.json() as Record<string, unknown>;
    expect(freeData.requestCredits).toBe(20);
    expect(freeData.remainingRequests).toBe(90);

    const gold = await makeUser({
      plan: 'gold', planExpiresAt: daysFromNow(20),
      requestCredits: 50, creditExpiresAt: daysFromNow(30)
    });
    const goldRes = await userBalanceRoute(new Request('http://localhost:3000/api/user/balance', {
      headers: { 'x-apikey': gold.apiKey as string, 'user-agent': 'balance-gold' }
    }));
    const goldData = await goldRes.json() as Record<string, unknown>;
    expect(goldData.requestCredits).toBe(50);
    expect(goldData.remainingRequests).toBeNull();
  });
});
