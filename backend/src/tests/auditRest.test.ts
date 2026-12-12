import { describe, expect, test } from 'bun:test';
import { router } from '@routes/index';
import { userUsageRoute } from '@routes/api/user/usage';
import { JobQueue, hashOwnerKey } from '@services/jobQueue.service';
import { db } from '@utils/db.util';

/**
 * Regressões da auditoria hospedada: /api/ em JSON, uso com chave,
 * prazo máximo de trabalho e cancelamento com estado real.
 */
describe('auditoria: rotas e trabalhos', () => {
  test('GET /api e /api/ respondem JSON, nunca HTML', async () => {
    for (const path of ['/api', '/api/']) {
      const res = await router(new Request(`http://localhost:3000${path}`));
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('application/json');
      const data = (await res.json()) as { status?: string };
      expect(data.status).toBe('online');
    }
  });

  test('usage aceita chave de API e devolve só o próprio uso, sem consumir cota', async () => {
    const user = db.getAllUsers()[0];
    const before = user.dailyRequests;
    const req = new Request('http://localhost:3000/api/user/usage', {
      headers: { 'x-apikey': user.apiKey }
    });
    const res = await userUsageRoute(req, new URL(req.url));
    expect(res.status).toBe(200);
    const data = (await res.json()) as { success: boolean; summary: { email: string } };
    expect(data.success).toBe(true);
    expect(data.summary.email).toBe(user.email);
    expect(db.findById(user.id)?.dailyRequests).toBe(before);
  });

  test('usage sem credencial continua recusando', async () => {
    const req = new Request('http://localhost:3000/api/user/usage');
    await expect(userUsageRoute(req, new URL(req.url))).rejects.toMatchObject({ statusCode: 401 });
  });

  test('trabalho em execução além do prazo vira failed na consulta', async () => {
    const queue = new JobQueue({
      download: { concurrency: 1, maxQueue: 5, maxActivePerOwner: 5, timeoutMs: 60, resultTtlMs: 60_000 }
    });
    try {
      const owner = hashOwnerKey('audit-deadline');
      const view = queue.submit('download', owner, () => new Promise(() => undefined));
      expect(view.status).toBe('running');
      expect(view.queuePosition).toBeNull();
      await new Promise(resolve => setTimeout(resolve, 130));
      const after = queue.get(view.id, owner);
      expect(after?.status).toBe('failed');
      expect(after?.error?.status).toBe(504);
      expect(after?.queuePosition).toBeNull();
    } finally {
      queue.resetForTests();
      queue.stopSweepForTests();
    }
  });

  test('erro específico de trabalho não é mascarado por texto genérico', async () => {
    const queue = new JobQueue();
    try {
      const owner = hashOwnerKey('audit-error');
      const { WarningError } = await import('@errors/index');
      const view = queue.submit('download', owner, async () => {
        throw new WarningError('Não foi possível obter o áudio desta faixa.', 502);
      });
      await new Promise(resolve => setTimeout(resolve, 30));
      const after = queue.get(view.id, owner);
      expect(after?.status).toBe('failed');
      expect(after?.error?.message).toBe('Não foi possível obter o áudio desta faixa.');
    } finally {
      queue.resetForTests();
      queue.stopSweepForTests();
    }
  });
});
