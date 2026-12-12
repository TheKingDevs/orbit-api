import { afterAll, describe, expect, test } from 'bun:test';
import { userKeyRotateRoute } from '@routes/api/user/keyRotate';
import { userKeyRoute } from '@routes/api/user/key';
import { adminUserDetailRoute } from '@routes/admin/userDetail';
import { authMiddleware } from '@middlewares/authMiddleware';
import { handleRouteError } from '@middlewares/errorHandler';
import { SESSION_COOKIE, CSRF_COOKIE, sessionManager } from '@services/session.service';
import { getDatabase } from '@services/mongo.service';
import { db } from '@utils/db.util';
import type { User } from '@models/User';

// Usuários descartáveis somente em memória: a guarda abaixo garante que
// nenhum banco conectado seja tocado por estes testes.
const createdIds: string[] = [];
const createdSessions: string[] = [];

function testUser(role: User['role'] = 'public'): User {
  const apiKey = db.generateApiKey();
  const user: User = {
    id: db.generateId(),
    email: `rotation-${crypto.randomUUID()}@example.invalid`,
    apiKey,
    token: apiKey,
    plan: 'free',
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

async function sessionHeaders(userId: string): Promise<Record<string, string>> {
  const session = await sessionManager.create(userId);
  createdSessions.push(session.id);
  return {
    cookie: `${SESSION_COOKIE}=${session.id}; ${CSRF_COOKIE}=${session.csrfToken}`,
    'x-csrf-token': session.csrfToken,
    // UA único por sessão para não misturar o limitador por impressão digital.
    'user-agent': `rotation-test-${crypto.randomUUID()}`
  };
}

function rotateRequest(headers: Record<string, string>, body: unknown): Request {
  return new Request('http://localhost/api/user/key/rotate', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body)
  });
}

async function callRotate(req: Request): Promise<Response> {
  try {
    return await userKeyRotateRoute(req);
  } catch (error) {
    return handleRouteError(error, '/api/user/key/rotate');
  }
}

function apiKeyStatus(apiKey: string): number {
  try {
    authMiddleware(
      new Request('http://localhost/api/user/balance', {
        headers: { 'x-apikey': apiKey, 'user-agent': `rotation-test-${crypto.randomUUID()}` }
      }),
      undefined,
      false
    );
    return 200;
  } catch (error) {
    return (error as { statusCode?: number }).statusCode ?? 500;
  }
}

describe('security: rotação da própria chave de API', () => {
  test('sem banco conectado (somente memória)', () => {
    expect(getDatabase()).toBeNull();
  });

  test('rotação revoga a chave antiga imediatamente e a nova funciona', async () => {
    const user = testUser();
    await db.addUser(user);
    const oldKey = user.apiKey;
    const headers = await sessionHeaders(user.id);

    const response = await callRotate(rotateRequest(headers, { confirm: true }));
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');

    const payload = await response.json();
    expect(payload.success).toBe(true);
    expect(payload.apiKey).not.toBe(oldKey);
    // orb_ + 32 bytes (256 bits) em base64url = 43 caracteres.
    expect(payload.apiKey).toMatch(/^orb_[A-Za-z0-9_-]{43}$/);
    expect(Number.isFinite(Date.parse(payload.rotatedAt))).toBe(true);
    expect(payload.rotationCount).toBe(1);
    expect(payload.message).toContain('revogada imediatamente');

    expect(apiKeyStatus(oldKey)).toBe(401);
    expect(apiKeyStatus(payload.apiKey)).toBe(200);
    expect(db.findByApiKey(oldKey)).toBeUndefined();
    expect(db.findById(user.id)?.apiKeyRotatedAt).toBe(payload.rotatedAt);
    expect(db.findById(user.id)?.apiKeyRotationCount).toBe(1);

    // A chave exibida no painel passa a ser a nova.
    const keyResponse = await userKeyRoute(
      new Request('http://localhost/api/user/key', { headers })
    );
    expect((await keyResponse.json()).apiKey).toBe(payload.apiKey);
  });

  test('sem sessão retorna 401 e não rotaciona', async () => {
    const user = testUser();
    await db.addUser(user);
    const oldKey = user.apiKey;

    const response = await callRotate(
      rotateRequest({ 'user-agent': `rotation-test-${crypto.randomUUID()}` }, { confirm: true })
    );
    expect(response.status).toBe(401);
    expect(db.findById(user.id)?.apiKey).toBe(oldKey);
  });

  test('chave de API sozinha não rotaciona (quem vazou não tranca o dono)', async () => {
    const user = testUser();
    await db.addUser(user);
    const oldKey = user.apiKey;

    const response = await callRotate(
      rotateRequest(
        { 'x-apikey': oldKey, 'user-agent': `rotation-test-${crypto.randomUUID()}` },
        { confirm: true }
      )
    );
    expect(response.status).toBe(401);
    expect(db.findById(user.id)?.apiKey).toBe(oldKey);
    expect(apiKeyStatus(oldKey)).toBe(200);
  });

  test('sem confirmação explícita retorna 422 e a chave fica intacta', async () => {
    const user = testUser();
    await db.addUser(user);
    const oldKey = user.apiKey;
    const headers = await sessionHeaders(user.id);

    for (const body of [{}, { confirm: false }, 'não-json']) {
      const response = await callRotate(rotateRequest(headers, body));
      expect(response.status).toBe(422);
      expect(db.findById(user.id)?.apiKey).toBe(oldKey);
    }
    expect(apiKeyStatus(oldKey)).toBe(200);
  });

  test('sessão sem CSRF retorna 403 e a chave fica intacta', async () => {
    const user = testUser();
    await db.addUser(user);
    const oldKey = user.apiKey;
    const headers = await sessionHeaders(user.id);
    delete headers['x-csrf-token'];

    const response = await callRotate(rotateRequest(headers, { confirm: true }));
    expect(response.status).toBe(403);
    expect(db.findById(user.id)?.apiKey).toBe(oldKey);
  });

  test('cooldown de 60s retorna 429 com Retry-After e mantém a chave vigente', async () => {
    const user = testUser();
    await db.addUser(user);
    const headers = await sessionHeaders(user.id);

    const first = await callRotate(rotateRequest(headers, { confirm: true }));
    expect(first.status).toBe(200);
    const currentKey = (await first.json()).apiKey;

    const second = await callRotate(rotateRequest(headers, { confirm: true }));
    expect(second.status).toBe(429);
    const retryAfter = Number(second.headers.get('retry-after'));
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(60);
    expect(db.findById(user.id)?.apiKey).toBe(currentKey);
    expect(apiKeyStatus(currentKey)).toBe(200);
  });

  test('rotacionar um usuário não afeta outro', async () => {
    const first = testUser();
    const second = testUser();
    await db.addUser(first);
    await db.addUser(second);
    const secondKey = second.apiKey;
    const headers = await sessionHeaders(first.id);

    const response = await callRotate(rotateRequest(headers, { confirm: true }));
    expect(response.status).toBe(200);
    expect(db.findById(second.id)?.apiKey).toBe(secondKey);
    expect(apiKeyStatus(secondKey)).toBe(200);
  });

  test('auditoria registra ids e instante, nunca o valor das chaves', async () => {
    const user = testUser();
    await db.addUser(user);
    const oldKey = user.apiKey;
    const headers = await sessionHeaders(user.id);

    const lines: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    };
    let newKey = '';
    try {
      const response = await callRotate(rotateRequest(headers, { confirm: true }));
      expect(response.status).toBe(200);
      newKey = (await response.json()).apiKey;
    } finally {
      console.log = originalLog;
    }

    const audit = lines.join('\n');
    expect(audit).toContain(user.id);
    expect(audit).not.toContain(oldKey);
    expect(audit).not.toContain(newKey);
  });
});

describe('security: rotação administrativa', () => {
  test('admin/owner rotaciona outro usuário sem cooldown, com auditoria', async () => {
    const owner = testUser('owner');
    const target = testUser();
    await db.addUser(owner);
    await db.addUser(target);
    const headers = await sessionHeaders(owner.id);

    const patch = async (): Promise<Response> => {
      const req = new Request(`http://localhost/api/admin/users/${target.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ rotateApiKey: true })
      });
      try {
        return await adminUserDetailRoute(req, new URL(req.url));
      } catch (error) {
        return handleRouteError(error, `/api/admin/users/${target.id}`);
      }
    };

    const firstKey = target.apiKey;
    const first = await patch();
    expect(first.status).toBe(200);
    const firstPayload = await first.json();
    expect(firstPayload.user.apiKey).not.toBe(firstKey);
    expect(firstPayload.user.apiKeyRotationCount).toBe(1);
    expect(firstPayload.user.apiKeyRotatedAt).toBeTruthy();
    expect(apiKeyStatus(firstKey)).toBe(401);

    // Emergência: segunda rotação imediata não esbarra no cooldown.
    const second = await patch();
    expect(second.status).toBe(200);
    const secondPayload = await second.json();
    expect(secondPayload.user.apiKey).not.toBe(firstPayload.user.apiKey);
    expect(secondPayload.user.apiKeyRotationCount).toBe(2);
    expect(apiKeyStatus(firstPayload.user.apiKey)).toBe(401);
    expect(apiKeyStatus(secondPayload.user.apiKey)).toBe(200);
  });

  test('admin não rotaciona a si mesmo nem outro admin por essa via', async () => {
    const admin = testUser('admin');
    const otherAdmin = testUser('admin');
    await db.addUser(admin);
    await db.addUser(otherAdmin);
    const adminKey = admin.apiKey;
    const otherKey = otherAdmin.apiKey;
    const headers = await sessionHeaders(admin.id);

    for (const targetId of [admin.id, otherAdmin.id]) {
      const req = new Request(`http://localhost/api/admin/users/${targetId}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ rotateApiKey: true })
      });
      let response: Response;
      try {
        response = await adminUserDetailRoute(req, new URL(req.url));
      } catch (error) {
        response = handleRouteError(error, `/api/admin/users/${targetId}`);
      }
      expect(response.status).toBe(403);
    }
    expect(db.findById(admin.id)?.apiKey).toBe(adminKey);
    expect(db.findById(otherAdmin.id)?.apiKey).toBe(otherKey);
  });

  afterAll(async () => {
    for (const sessionId of createdSessions) sessionManager.destroy(sessionId);
    for (const id of createdIds) {
      if (db.findById(id)) await db.deleteUserById(id);
    }
  });
});
