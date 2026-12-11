import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, unlinkSync } from 'fs';
import { join } from 'path';
import { randomUUID } from 'crypto';
import { submitImageJobRoute, getImageJobRoute, cancelImageJobRoute } from '@routes/api/ai/imageJobs';
import { submitDownloadJobRoute, getDownloadJobRoute, cancelDownloadJobRoute } from '@routes/api/download/jobs';
import { jobQueue } from '@services/jobQueue.service';
import { clearImageGenerationCache, resetImageGenerationPacing } from '@services/imageGeneration.service';
import { db } from '@utils/db.util';
import type { User } from '@models/User';

const originalFetch = globalThis.fetch;
const originalMinInterval = process.env.IMAGE_GEN_MIN_INTERVAL_MS;
const originalApiKey = process.env.IMAGE_GEN_API_KEY;

const FIXTURE_PATH = join(import.meta.dir, '..', '..', 'image-jobs-fixture.jpg');

let fixtureBytes: Buffer;

function makeUser(): { apiKey: string; userAgent: string } {
  const id = `image-jobs-test-${randomUUID()}`;
  const user: User = {
    id,
    email: `${id}@example.test`,
    apiKey: `test-image-jobs-${randomUUID()}`,
    token: randomUUID(),
    plan: 'free',
    role: 'public',
    dailyRequests: 0,
    lastResetDate: new Date().toISOString().split('T')[0],
    monthlyRequests: 0,
    lastMonthlyResetMonth: new Date().toISOString().slice(0, 7),
    violationCount: 0
  };
  void db.addUser(user);
  return { apiKey: user.apiKey as string, userAgent: `image-jobs-test/${randomUUID()}` };
}

function jobRequest(path: string, method: string, apiKey: string, userAgent: string, body?: Record<string, unknown>): Request {
  return new Request(`http://localhost:3101${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'x-apikey': apiKey, 'user-agent': userAgent },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
}

function mockFetch(handler: (url: string, init?: RequestInit) => Promise<Response>): void {
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => handler(String(url), init)) as unknown as typeof fetch;
}

function fixtureResponse(): Response {
  return new Response(fixtureBytes, { headers: { 'content-type': 'image/jpeg' } });
}

function cleanupStoredFile(imageUrl: string): void {
  const filename = imageUrl.split('/storage/')[1];
  if (!filename) return;
  const filePath = join(process.cwd(), 'storage', filename);
  if (existsSync(filePath)) unlinkSync(filePath);
}

async function pollJob(
  jobId: string,
  apiKey: string,
  userAgent: string,
  until: (job: Record<string, unknown>) => boolean,
  timeoutMs = 10_000
): Promise<Record<string, unknown>> {
  const started = Date.now();
  let last: Record<string, unknown> = {};
  while (Date.now() - started < timeoutMs) {
    const response = await getImageJobRoute(
      jobRequest(`/api/ai/image/jobs/${jobId}`, 'GET', apiKey, userAgent),
      new URL(`http://localhost:3101/api/ai/image/jobs/${jobId}`)
    );
    const data = (await response.json()) as { job: Record<string, unknown> };
    last = data.job;
    if (until(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return last;
}

beforeAll(async () => {
  // Fixture 512x512 gerada localmente (sem serviço externo): o corte da
  // marca remove 64 px da base, então a saída deve ser 512x448.
  const proc = Bun.spawn(
    ['ffmpeg', '-y', '-nostdin', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=0x2E7DE0:s=512x512:d=1', '-frames:v', '1', FIXTURE_PATH],
    { stdout: 'pipe', stderr: 'pipe' }
  );
  const exitCode = await proc.exited;
  expect(exitCode).toBe(0);
  fixtureBytes = Buffer.from(await Bun.file(FIXTURE_PATH).arrayBuffer());
});

afterAll(() => {
  try {
    unlinkSync(FIXTURE_PATH);
  } catch {
    /* fixture pode já ter sido removida */
  }
});

beforeEach(() => {
  process.env.IMAGE_GEN_MIN_INTERVAL_MS = '0';
  if (originalApiKey === undefined) delete process.env.IMAGE_GEN_API_KEY;
  else process.env.IMAGE_GEN_API_KEY = originalApiKey;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  jobQueue.resetForTests();
  clearImageGenerationCache();
  resetImageGenerationPacing();
  if (originalMinInterval === undefined) delete process.env.IMAGE_GEN_MIN_INTERVAL_MS;
  else process.env.IMAGE_GEN_MIN_INTERVAL_MS = originalMinInterval;
  if (originalApiKey === undefined) delete process.env.IMAGE_GEN_API_KEY;
  else process.env.IMAGE_GEN_API_KEY = originalApiKey;
});

describe('trabalhos de geração de imagem', () => {
  test('submit devolve 202 na hora e o polling chega a succeeded com a imagem real', async () => {
    const { apiKey, userAgent } = makeUser();
    mockFetch(async () => fixtureResponse());
    const started = Date.now();
    const response = await submitImageJobRoute(
      jobRequest('/api/ai/image/jobs', 'POST', apiKey, userAgent, { prompt: 'um farol na costa', seed: 101 })
    );
    expect(Date.now() - started).toBeLessThan(500);
    expect(response.status).toBe(202);
    const data = (await response.json()) as { job: Record<string, unknown> };
    expect(data.job.id).toBeString();
    expect(data.job.type).toBe('image-generation');
    expect(data.job.status).toMatch(/^(queued|running)$/);
    expect(typeof data.job.queuePosition).toBe('number');
    expect(typeof data.job.queuedAt).toBe('string');
    const job = await pollJob(String(data.job.id), apiKey, userAgent, (j) => j.status === 'succeeded' || j.status === 'failed');
    expect(job.status).toBe('succeeded');
    expect(job.queuePosition).toBeNull();
    expect(typeof job.startedAt).toBe('string');
    expect(typeof job.finishedAt).toBe('string');
    const result = job.result as Record<string, unknown>;
    expect(String(result.imageUrl)).toContain('/storage/');
    expect(result.width).toBe(512);
    expect(result.height).toBe(448);
    expect(result.seed).toBe(101);
    cleanupStoredFile(String(result.imageUrl));
  });

  test('polling de status não consome cota do plano', async () => {
    const { apiKey, userAgent } = makeUser();
    mockFetch(async () => fixtureResponse());
    const response = await submitImageJobRoute(
      jobRequest('/api/ai/image/jobs', 'POST', apiKey, userAgent, { prompt: 'um farol na costa 2', seed: 102 })
    );
    const data = (await response.json()) as { job: Record<string, unknown> };
    const user = db.findByApiKey(apiKey);
    expect(user?.dailyRequests).toBe(1);
    for (let i = 0; i < 3; i += 1) {
      await getImageJobRoute(
        jobRequest(`/api/ai/image/jobs/${String(data.job.id)}`, 'GET', apiKey, userAgent),
        new URL(`http://localhost:3101/api/ai/image/jobs/${String(data.job.id)}`)
      );
    }
    expect(db.findByApiKey(apiKey)?.dailyRequests).toBe(1);
    const job = await pollJob(String(data.job.id), apiKey, userAgent, (j) => j.status === 'succeeded' || j.status === 'failed');
    expect(job.status).toBe('succeeded');
    cleanupStoredFile(String((job.result as Record<string, unknown>).imageUrl));
  });

  test('mesma imagem nunca é gerada duas vezes (cache determinístico)', async () => {
    const { apiKey, userAgent } = makeUser();
    let calls = 0;
    mockFetch(async () => {
      calls += 1;
      return fixtureResponse();
    });
    const submit = async (): Promise<string> => {
      const response = await submitImageJobRoute(
        jobRequest('/api/ai/image/jobs', 'POST', apiKey, userAgent, { prompt: 'um farol na costa 3', seed: 103 })
      );
      const data = (await response.json()) as { job: Record<string, unknown> };
      const job = await pollJob(String(data.job.id), apiKey, userAgent, (j) => j.status === 'succeeded' || j.status === 'failed');
      expect(job.status).toBe('succeeded');
      return String((job.result as Record<string, unknown>).imageUrl);
    };
    const first = await submit();
    const second = await submit();
    expect(calls).toBe(1);
    expect(second).toBe(first);
    cleanupStoredFile(first);
  });

  test('modo anônimo usa o endpoint sem chave e sem Authorization', async () => {
    const { apiKey, userAgent } = makeUser();
    const seen: Array<{ url: string; auth?: string }> = [];
    mockFetch(async (url, init) => {
      seen.push({ url, auth: (init?.headers as Record<string, string> | undefined)?.Authorization });
      return fixtureResponse();
    });
    const response = await submitImageJobRoute(
      jobRequest('/api/ai/image/jobs', 'POST', apiKey, userAgent, { prompt: 'um farol na costa 4', seed: 104 })
    );
    const data = (await response.json()) as { job: Record<string, unknown> };
    const job = await pollJob(String(data.job.id), apiKey, userAgent, (j) => j.status === 'succeeded' || j.status === 'failed');
    expect(job.status).toBe('succeeded');
    expect(seen.length).toBe(1);
    expect(seen[0].url).toContain('image.pollinations.ai/prompt/');
    expect(seen[0].auth).toBeUndefined();
    cleanupStoredFile(String((job.result as Record<string, unknown>).imageUrl));
  });

  test('com chave registrada usa o endpoint autenticado e ignora o intervalo mínimo', async () => {
    process.env.IMAGE_GEN_API_KEY = 'sk_test_ficticia';
    process.env.IMAGE_GEN_MIN_INTERVAL_MS = '45000';
    const { apiKey, userAgent } = makeUser();
    const seen: Array<{ url: string; auth?: string }> = [];
    mockFetch(async (url, init) => {
      seen.push({ url, auth: (init?.headers as Record<string, string> | undefined)?.Authorization });
      return fixtureResponse();
    });
    const started = Date.now();
    const submit = async (prompt: string, seed: number): Promise<Record<string, unknown>> => {
      const response = await submitImageJobRoute(
        jobRequest('/api/ai/image/jobs', 'POST', apiKey, userAgent, { prompt, seed })
      );
      const data = (await response.json()) as { job: Record<string, unknown> };
      return pollJob(String(data.job.id), apiKey, userAgent, (j) => j.status === 'succeeded' || j.status === 'failed');
    };
    const first = await submit('um farol na costa 5', 105);
    const second = await submit('um farol na costa 6', 106);
    // Com o intervalo anônimo de 45s, duas gerações levariam 45s+; com a
    // chave, as duas terminam em segundos.
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(first.status).toBe('succeeded');
    expect(second.status).toBe('succeeded');
    expect(seen).toHaveLength(2);
    for (const call of seen) {
      expect(call.url).toContain('gen.pollinations.ai/image/');
      expect(call.auth).toBe('Bearer sk_test_ficticia');
    }
    cleanupStoredFile(String((first.result as Record<string, unknown>).imageUrl));
    cleanupStoredFile(String((second.result as Record<string, unknown>).imageUrl));
  });

  test('outro dono recebe 404 ao consultar o trabalho (nunca 403)', async () => {
    const ownerA = makeUser();
    const ownerB = makeUser();
    mockFetch(async () => fixtureResponse());
    const response = await submitImageJobRoute(
      jobRequest('/api/ai/image/jobs', 'POST', ownerA.apiKey, ownerA.userAgent, { prompt: 'um farol na costa 7', seed: 107 })
    );
    const data = (await response.json()) as { job: Record<string, unknown> };
    const req = jobRequest(`/api/ai/image/jobs/${String(data.job.id)}`, 'GET', ownerB.apiKey, ownerB.userAgent);
    await expect(getImageJobRoute(req, new URL(req.url))).rejects.toMatchObject({ statusCode: 404 });
    const job = await pollJob(String(data.job.id), ownerA.apiKey, ownerA.userAgent, (j) => j.status === 'succeeded' || j.status === 'failed');
    cleanupStoredFile(String((job.result as Record<string, unknown>).imageUrl));
  });

  test('cancelar trabalho na fila devolve cancelled e sem resultado', async () => {
    const { apiKey, userAgent } = makeUser();
    let release!: () => void;
    const gate = new Promise<Response>((resolve) => {
      release = () => resolve(fixtureResponse());
    });
    mockFetch(async () => gate);
    // Ocupa o worker com a primeira geração; a segunda fica na fila.
    const first = await submitImageJobRoute(
      jobRequest('/api/ai/image/jobs', 'POST', apiKey, userAgent, { prompt: 'um farol na costa 8', seed: 108 })
    );
    const firstData = (await first.json()) as { job: Record<string, unknown> };
    const second = await submitImageJobRoute(
      jobRequest('/api/ai/image/jobs', 'POST', apiKey, userAgent, { prompt: 'um farol na costa 9', seed: 109 })
    );
    const secondData = (await second.json()) as { job: Record<string, unknown> };
    expect(secondData.job.status).toBe('queued');
    const cancelReq = jobRequest(`/api/ai/image/jobs/${String(secondData.job.id)}`, 'DELETE', apiKey, userAgent);
    const cancelResponse = await cancelImageJobRoute(cancelReq, new URL(cancelReq.url));
    const cancelled = (await cancelResponse.json()) as { job: Record<string, unknown> };
    expect(cancelled.job.status).toBe('cancelled');
    expect(cancelled.job.result).toBeUndefined();
    release();
    const job = await pollJob(String(firstData.job.id), apiKey, userAgent, (j) => j.status === 'succeeded' || j.status === 'failed');
    cleanupStoredFile(String((job.result as Record<string, unknown>).imageUrl));
  });

  test('servidor responde rápido ao status com a fila cheia', async () => {
    mockFetch(async () => new Promise<Response>(() => undefined));
    const owners = Array.from({ length: 5 }, () => makeUser());
    const ids: string[] = [];
    for (const owner of owners) {
      for (let i = 0; i < 2; i += 1) {
        const response = await submitImageJobRoute(
          jobRequest('/api/ai/image/jobs', 'POST', owner.apiKey, owner.userAgent, { prompt: `fila cheia ${owner.apiKey.slice(-4)}-${i}`, seed: 200 + i })
        );
        expect(response.status).toBe(202);
        const data = (await response.json()) as { job: Record<string, unknown> };
        ids.push(String(data.job.id));
      }
    }
    // 11º trabalho preenche a última vaga da fila (1 em execução + 10 na fila).
    const eleventh = makeUser();
    const eleventhResponse = await submitImageJobRoute(
      jobRequest('/api/ai/image/jobs', 'POST', eleventh.apiKey, eleventh.userAgent, { prompt: 'fila cheia décimo primeiro', seed: 298 })
    );
    expect(eleventhResponse.status).toBe(202);
    // Fila cheia: o 12º envio é 429 real.
    const extra = makeUser();
    await expect(
      submitImageJobRoute(
        jobRequest('/api/ai/image/jobs', 'POST', extra.apiKey, extra.userAgent, { prompt: 'fila cheia extra', seed: 299 })
      )
    ).rejects.toMatchObject({ statusCode: 429 });
    // E a consulta de status continua rápida com a fila cheia.
    const started = Date.now();
    const statusReq = jobRequest(`/api/ai/image/jobs/${ids[5]}`, 'GET', owners[2].apiKey, owners[2].userAgent);
    const statusResponse = await getImageJobRoute(statusReq, new URL(statusReq.url));
    expect(Date.now() - started).toBeLessThan(1000);
    const statusData = (await statusResponse.json()) as { job: Record<string, unknown> };
    expect(statusData.job.status).toBe('queued');
    expect(typeof statusData.job.queuePosition).toBe('number');
  });

  test('respostas de trabalho não contêm campos de progresso inventado', async () => {
    const { apiKey, userAgent } = makeUser();
    mockFetch(async () => fixtureResponse());
    const response = await submitImageJobRoute(
      jobRequest('/api/ai/image/jobs', 'POST', apiKey, userAgent, { prompt: 'um farol na costa 10', seed: 110 })
    );
    const body = await response.text();
    expect(body).not.toContain('"progress"');
    expect(body).not.toContain('"percent"');
    expect(body).not.toContain('"eta"');
    const data = JSON.parse(body) as { job: Record<string, unknown> };
    const job = await pollJob(String(data.job.id), apiKey, userAgent, (j) => j.status === 'succeeded' || j.status === 'failed');
    const serialized = JSON.stringify(job);
    expect(serialized).not.toContain('"progress"');
    expect(serialized).not.toContain('"percent"');
    expect(serialized).not.toContain('"eta"');
    cleanupStoredFile(String((job.result as Record<string, unknown>).imageUrl));
  });
});

describe('trabalhos de download', () => {
  test('plataforma inválida e parâmetros ausentes devolvem 422 sem enfileirar', async () => {
    const { apiKey, userAgent } = makeUser();
    await expect(
      submitDownloadJobRoute(jobRequest('/api/download/jobs', 'POST', apiKey, userAgent, { platform: 'napster', url: 'https://example.com/x' }))
    ).rejects.toMatchObject({ statusCode: 422 });
    await expect(
      submitDownloadJobRoute(jobRequest('/api/download/jobs', 'POST', apiKey, userAgent, { platform: 'spotify' }))
    ).rejects.toMatchObject({ statusCode: 422 });
    await expect(
      submitDownloadJobRoute(jobRequest('/api/download/jobs', 'POST', apiKey, userAgent, { platform: 'play_audio' }))
    ).rejects.toMatchObject({ statusCode: 422 });
  });

  test('trabalho de download desconhecido devolve 404 para GET e DELETE', async () => {
    const { apiKey, userAgent } = makeUser();
    const getReq = jobRequest('/api/download/jobs/inexistente', 'GET', apiKey, userAgent);
    await expect(getDownloadJobRoute(getReq, new URL(getReq.url))).rejects.toMatchObject({ statusCode: 404 });
    const delReq = jobRequest('/api/download/jobs/inexistente', 'DELETE', apiKey, userAgent);
    await expect(cancelDownloadJobRoute(delReq, new URL(delReq.url))).rejects.toMatchObject({ statusCode: 404 });
  });

  test('consulta de status de download não consome cota do plano', async () => {
    const { apiKey, userAgent } = makeUser();
    const getReq = jobRequest('/api/download/jobs/inexistente', 'GET', apiKey, userAgent);
    await expect(getDownloadJobRoute(getReq, new URL(getReq.url))).rejects.toMatchObject({ statusCode: 404 });
    expect(db.findByApiKey(apiKey)?.dailyRequests).toBe(0);
  });
});
