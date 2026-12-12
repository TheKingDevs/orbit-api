import { afterAll, describe, expect, test } from 'bun:test';
import { db } from '@utils/db.util';
import { validateSafeUrl } from '@utils/urlSecurity.util';
import { readJsonBodyLimited } from '@utils/request.util';
import { Semaphore } from '@utils/semaphore.util';
import { JobQueue } from '@services/jobQueue.service';
import { SESSION_COOKIE, CSRF_COOKIE, sessionManager } from '@services/session.service';
import { managerKeysRoute } from '@routes/admin/managerKeys';
import { userManagerRoute } from '@routes/admin/userManager';
import { billingService } from '@modules/billing/billing.service';
import { mercadoPagoGateway } from '@modules/billing/mercadoPago.gateway';
import type { User } from '@models/User';

const createdIds: string[] = [];
const originalOwnerEmail = process.env.OWNER_EMAIL;

function testUser(role: User['role'], email: string, plan: User['plan'] = 'free'): User {
  const apiKey = db.generateApiKey();
  const user: User = {
    id: db.generateId(),
    email,
    apiKey,
    token: apiKey,
    plan,
    role,
    dailyRequests: 0,
    lastResetDate: new Date().toISOString().slice(0, 10),
    monthlyRequests: 0,
    lastMonthlyResetMonth: new Date().toISOString().slice(0, 7),
    violationCount: 0
  };
  createdIds.push(user.id);
  return user;
}

afterAll(async () => {
  if (originalOwnerEmail === undefined) delete process.env.OWNER_EMAIL;
  else process.env.OWNER_EMAIL = originalOwnerEmail;
  for (const id of createdIds) {
    if (db.findById(id)) await db.deleteUserById(id);
  }
});

describe('segurança: administração e chaves', () => {
  test('admin não lista chave de owner nem de outro admin', async () => {
    const owner = testUser('owner', `sec-owner-${crypto.randomUUID()}@example.invalid`, 'gold');
    const admin = testUser('admin', `sec-admin-${crypto.randomUUID()}@example.invalid`);
    const otherAdmin = testUser('admin', `sec-admin2-${crypto.randomUUID()}@example.invalid`);
    await db.addUser(owner);
    await db.addUser(admin);
    await db.addUser(otherAdmin);
    const session = await sessionManager.create(admin.id);
    try {
      const req = new Request('http://localhost/api/admin/keys', {
        headers: { cookie: `${SESSION_COOKIE}=${session.id}; ${CSRF_COOKIE}=${session.csrfToken}` }
      });
      const body = await (await managerKeysRoute(req)).json() as { keys: Array<{ email: string; apiKey: string }> };
      expect(body.keys.some(k => k.email === owner.email)).toBe(false);
      expect(body.keys.some(k => k.email === otherAdmin.email)).toBe(false);
      expect(body.keys.some(k => k.apiKey === owner.apiKey)).toBe(false);
    } finally {
      sessionManager.destroy(session.id);
    }
  });

  test('admin não cria conta com e-mail reservado nem e-mail duplicado', async () => {
    process.env.OWNER_EMAIL = 'reservado@example.invalid';
    const admin = testUser('admin', `sec-admin3-${crypto.randomUUID()}@example.invalid`);
    await db.addUser(admin);
    const session = await sessionManager.create(admin.id);
    const headers = {
      cookie: `${SESSION_COOKIE}=${session.id}; ${CSRF_COOKIE}=${session.csrfToken}`,
      'x-csrf-token': session.csrfToken,
      'content-type': 'application/json'
    };
    try {
      const reserved = new Request('http://localhost/api/admin/users', {
        method: 'POST', headers,
        body: JSON.stringify({ email: 'reservado@example.invalid', plan: 'gold', role: 'public' })
      });
      await expect(userManagerRoute(reserved)).rejects.toMatchObject({ statusCode: 403 });

      const duplicate = new Request('http://localhost/api/admin/users', {
        method: 'POST', headers,
        body: JSON.stringify({ email: admin.email, plan: 'free', role: 'public' })
      });
      await expect(userManagerRoute(duplicate)).rejects.toMatchObject({ statusCode: 422 });
    } finally {
      sessionManager.destroy(session.id);
    }
  });
});

describe('segurança: URL externa', () => {
  test('rejeita domínio falso de plataforma e porta não padrão', () => {
    expect(() => validateSafeUrl('https://pinterest.ev.co/pin/1', { platform: 'pinterest' })).toThrow();
    expect(validateSafeUrl('https://br.pinterest.com/pin/1', { platform: 'pinterest' })).toContain('pinterest.com');
    expect(() => validateSafeUrl('https://www.youtube.com:8443/watch?v=x', { platform: 'youtube' })).toThrow();
    expect(() => validateSafeUrl('https://example.com:22/')).toThrow();
    expect(() => validateSafeUrl('http://169.254.169.254/latest/meta-data')).toThrow();
    expect(() => validateSafeUrl('https://metadata.google.internal/')).toThrow();
  });
});

describe('segurança: corpo, fila e erro de trabalho', () => {
  test('JSON chunked acima do teto é cortado sem Content-Length', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(JSON.stringify({ prompt: 'x'.repeat(200_000) })));
        controller.close();
      }
    });
    const req = new Request('http://localhost/api/jobs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: stream,
      // @ts-expect-error duplex é exigido pelo runtime para corpo em stream
      duplex: 'half'
    });
    await expect(readJsonBodyLimited(req, 64 * 1024)).rejects.toMatchObject({ statusCode: 413 });
  });

  test('semáforo recusa fila além do teto', async () => {
    const semaphore = new Semaphore(1, 1);
    let releaseFirst!: () => void;
    const first = semaphore.run(() => new Promise<void>(resolve => { releaseFirst = resolve; }));
    const second = semaphore.run(async () => undefined);
    await expect(semaphore.run(async () => undefined)).rejects.toMatchObject({ statusCode: 429 });
    releaseFirst();
    await first;
    await second;
  });

  test('erro interno de trabalho não expõe detalhe', async () => {
    const queue = new JobQueue();
    try {
      const job = queue.submit('download', 'dono-teste', async () => {
        throw new Error('origem interna https://interno.example/caminho-secreto');
      });
      await new Promise(resolve => setTimeout(resolve, 30));
      const view = queue.get(job.id, 'dono-teste');
      expect(view?.status).toBe('failed');
      expect(view?.error?.message).not.toContain('interno.example');
      expect(queue.get(job.id, 'outro-dono')).toBeUndefined();
    } finally {
      queue.stopSweepForTests();
    }
  });
});

describe('segurança: cobrança', () => {
  test('reenvio de notificação de pedido antigo não concede de novo', async () => {
    const buyer = testUser('public', `sec-buyer-${crypto.randomUUID()}@example.invalid`);
    await db.addUser(buyer);
    const gateway = mercadoPagoGateway as unknown as Record<string, unknown>;
    const originalCreate = gateway.createOrder;
    const originalGet = gateway.getOrder;
    const orders = new Map<string, Record<string, unknown>>();
    let sequence = 0;
    gateway.createOrder = async (input: { orderId: string; amount: string }) => {
      const id = `mp-sec-${++sequence}-${crypto.randomUUID()}`;
      orders.set(id, {
        id, status: 'processed', external_reference: input.orderId,
        total_amount: input.amount, total_paid_amount: input.amount, currency: 'BRL'
      });
      return { id, checkoutUrl: 'https://example.invalid/checkout' };
    };
    gateway.getOrder = async (id: string) => orders.get(id);
    try {
      await billingService.createCheckout(buyer, 'basic');
      const firstId = [...orders.keys()][0];
      await billingService.processWebhook(firstId);
      expect(buyer.requestCredits).toBe(1500);

      await billingService.createCheckout(buyer, 'basic');
      const secondId = [...orders.keys()][1];
      await billingService.processWebhook(secondId);
      expect(buyer.requestCredits).toBe(3000);

      await billingService.processWebhook(firstId);
      expect(buyer.requestCredits).toBe(3000);
    } finally {
      gateway.createOrder = originalCreate;
      gateway.getOrder = originalGet;
    }
  });
});
