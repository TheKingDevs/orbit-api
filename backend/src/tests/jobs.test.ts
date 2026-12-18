import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, unlinkSync } from 'fs';
import { join } from 'path';
import { randomUUID } from 'crypto';
import { submitJobRoute, listJobsRoute, getJobRoute, cancelJobRoute } from '@routes/api/jobs';
import { router } from '@routes/index';
import { jobQueue } from '@services/jobQueue.service';
import { clearImageGenerationCache, resetImageGenerationPacing } from '@services/imageGeneration.service';
import { db } from '@utils/db.util';
import type { User } from '@models/User';

const originalFetch = globalThis.fetch;
const originalMinInterval = process.env.IMAGE_GEN_MIN_INTERVAL_MS;
const originalApiKey = process.env.IMAGE_GEN_API_KEY;

const FIXTURE_PATH = join(import.meta.dir, '..', '..', 'image-jobs-fixture.jpg');

let fixtureBytes: Buffer;

function makeUser(): { id: string; apiKey: string; userAgent: string } {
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
  return { id, apiKey: user.apiKey as string, userAgent: `image-jobs-test/${randomUUID()}` };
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
  const filename = imageUrl.split('/storage/')[1].split('?')[0];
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
    const response = await getJobRoute(
      jobRequest(`/api/jobs/${jobId}`, 'GET', apiKey, userAgent),
      new URL(`http://localhost:3101/api/jobs/${jobId}`)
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

describe('trabalhos de geração de imagem (POST /api/jobs type image)', () => {
  test('submit devolve 202 na hora e o polling chega a succeeded com a imagem real', async () => {
    const { apiKey, userAgent } = makeUser();
    mockFetch(async () => fixtureResponse());
    const started = Date.now();
    const response = await submitJobRoute(
      jobRequest('/api/jobs', 'POST', apiKey, userAgent, { type: 'image', prompt: 'um farol na costa', seed: 101 })
    );
    expect(Date.now() - started).toBeLessThan(500);
    expect(response.status).toBe(202);
    const data = (await response.json()) as { job: Record<string, unknown> };
    expect(data.job.id).toBeString();
    expect(data.job.type).toBe('image-generation');
    expect(data.job.status).toMatch(/^(queued|running)$/);
    // Posição só existe na fila; executando, é null.
    expect(data.job.queuePosition === null || typeof data.job.queuePosition === 'number').toBe(true);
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
    const response = await submitJobRoute(
      jobRequest('/api/jobs', 'POST', apiKey, userAgent, { type: 'image', prompt: 'um farol na costa 2', seed: 102 })
    );
    const data = (await response.json()) as { job: Record<string, unknown> };
    const user = db.findByApiKey(apiKey);
    expect(user?.dailyRequests).toBe(1);
    for (let i = 0; i < 3; i += 1) {
      await getJobRoute(
        jobRequest(`/api/jobs/${String(data.job.id)}`, 'GET', apiKey, userAgent),
        new URL(`http://localhost:3101/api/jobs/${String(data.job.id)}`)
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
      const response = await submitJobRoute(
        jobRequest('/api/jobs', 'POST', apiKey, userAgent, { type: 'image', prompt: 'um farol na costa 3', seed: 103 })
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
    const response = await submitJobRoute(
      jobRequest('/api/jobs', 'POST', apiKey, userAgent, { type: 'image', prompt: 'um farol na costa 4', seed: 104 })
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
      const response = await submitJobRoute(
        jobRequest('/api/jobs', 'POST', apiKey, userAgent, { type: 'image', prompt, seed })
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
    const response = await submitJobRoute(
      jobRequest('/api/jobs', 'POST', ownerA.apiKey, ownerA.userAgent, { type: 'image', prompt: 'um farol na costa 7', seed: 107 })
    );
    const data = (await response.json()) as { job: Record<string, unknown> };
    const req = jobRequest(`/api/jobs/${String(data.job.id)}`, 'GET', ownerB.apiKey, ownerB.userAgent);
    await expect(getJobRoute(req, new URL(req.url))).rejects.toMatchObject({ statusCode: 404 });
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
    const first = await submitJobRoute(
      jobRequest('/api/jobs', 'POST', apiKey, userAgent, { type: 'image', prompt: 'um farol na costa 8', seed: 108 })
    );
    const firstData = (await first.json()) as { job: Record<string, unknown> };
    const second = await submitJobRoute(
      jobRequest('/api/jobs', 'POST', apiKey, userAgent, { type: 'image', prompt: 'um farol na costa 9', seed: 109 })
    );
    const secondData = (await second.json()) as { job: Record<string, unknown> };
    expect(secondData.job.status).toBe('queued');
    const cancelReq = jobRequest(`/api/jobs/${String(secondData.job.id)}`, 'DELETE', apiKey, userAgent);
    const cancelResponse = await cancelJobRoute(cancelReq, new URL(cancelReq.url));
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
        const response = await submitJobRoute(
          jobRequest('/api/jobs', 'POST', owner.apiKey, owner.userAgent, { type: 'image', prompt: `fila cheia ${owner.apiKey.slice(-4)}-${i}`, seed: 200 + i })
        );
        expect(response.status).toBe(202);
        const data = (await response.json()) as { job: Record<string, unknown> };
        ids.push(String(data.job.id));
      }
    }
    // 11º trabalho preenche a última vaga da fila (1 em execução + 10 na fila).
    const eleventh = makeUser();
    const eleventhResponse = await submitJobRoute(
      jobRequest('/api/jobs', 'POST', eleventh.apiKey, eleventh.userAgent, { type: 'image', prompt: 'fila cheia décimo primeiro', seed: 298 })
    );
    expect(eleventhResponse.status).toBe(202);
    // Fila cheia: o 12º envio é 429 real.
    const extra = makeUser();
    await expect(
      submitJobRoute(
        jobRequest('/api/jobs', 'POST', extra.apiKey, extra.userAgent, { type: 'image', prompt: 'fila cheia extra', seed: 299 })
      )
    ).rejects.toMatchObject({ statusCode: 429 });
    // Fila cheia não consome cota: a capacidade é checada antes do consumo.
    expect(db.findByApiKey(extra.apiKey)?.dailyRequests).toBe(0);
    // E a consulta de status continua rápida com a fila cheia.
    const started = Date.now();
    const statusReq = jobRequest(`/api/jobs/${ids[5]}`, 'GET', owners[2].apiKey, owners[2].userAgent);
    const statusResponse = await getJobRoute(statusReq, new URL(statusReq.url));
    expect(Date.now() - started).toBeLessThan(1000);
    const statusData = (await statusResponse.json()) as { job: Record<string, unknown> };
    expect(statusData.job.status).toBe('queued');
    expect(typeof statusData.job.queuePosition).toBe('number');
  });

  test('respostas de trabalho não contêm campos de progresso inventado', async () => {
    const { apiKey, userAgent } = makeUser();
    mockFetch(async () => fixtureResponse());
    const response = await submitJobRoute(
      jobRequest('/api/jobs', 'POST', apiKey, userAgent, { type: 'image', prompt: 'um farol na costa 10', seed: 110 })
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

describe('trabalhos de download (POST /api/jobs type download)', () => {
  test('plataforma inválida e parâmetros ausentes devolvem 422 sem enfileirar', async () => {
    const { apiKey, userAgent } = makeUser();
    await expect(
      submitJobRoute(jobRequest('/api/jobs', 'POST', apiKey, userAgent, { type: 'download', platform: 'napster', url: 'https://example.com/x' }))
    ).rejects.toMatchObject({ statusCode: 422 });
    await expect(
      submitJobRoute(jobRequest('/api/jobs', 'POST', apiKey, userAgent, { type: 'download', platform: 'spotify' }))
    ).rejects.toMatchObject({ statusCode: 422 });
    await expect(
      submitJobRoute(jobRequest('/api/jobs', 'POST', apiKey, userAgent, { type: 'download', platform: 'play_audio' }))
    ).rejects.toMatchObject({ statusCode: 422 });
    // Validação acontece antes do consumo: 422 não cobra cota nem enfileira.
    expect(db.findByApiKey(apiKey)?.dailyRequests).toBe(0);
    const listReq = jobRequest('/api/jobs', 'GET', apiKey, userAgent);
    const listData = (await (await listJobsRoute(listReq, new URL(listReq.url))).json()) as { jobs: unknown[] };
    expect(listData.jobs).toHaveLength(0);
  });

  test('todas as plataformas de mídia têm trabalho: tipo inválido é 422 e pin conclui', async () => {
    const { apiKey, userAgent } = makeUser();
    await expect(
      submitJobRoute(jobRequest('/api/jobs', 'POST', apiKey, userAgent, {
        type: 'download', platform: 'pinterest',
        url: 'https://www.pinterest.com/pin/123456789/', mediaType: 'audio'
      }))
    ).rejects.toMatchObject({ statusCode: 422 });
    expect(db.findByApiKey(apiKey)?.dailyRequests).toBe(0);

    const originalProxy = process.env.HTTPS_PROXY;
    process.env.HTTPS_PROXY = 'http://127.0.0.1:9';
    try {
      mockFetch(async () => Response.json({
        status: 'success',
        data: [{
          id: '123456789',
          images: { '736x': { url: 'https://i.pinimg.com/736x/aa/bb/cc.jpg', width: 736 } }
        }]
      }));
      const started = Date.now();
      const response = await submitJobRoute(
        jobRequest('/api/jobs', 'POST', apiKey, userAgent, {
          type: 'download', platform: 'pinterest',
          url: 'https://www.pinterest.com/pin/123456789/', mediaType: 'image'
        })
      );
      expect(response.status).toBe(202);
      expect(Date.now() - started).toBeLessThan(1_000);
      const data = (await response.json()) as { job: Record<string, unknown> };
      const job = await pollJob(String(data.job.id), apiKey, userAgent, (j) => j.status === 'succeeded' || j.status === 'failed');
      expect(job.status).toBe('succeeded');
      const result = job.result as Record<string, unknown>;
      expect(result.mediaType).toBe('image');
      expect(String(result.downloadUrl)).toContain('/storage/');
      cleanupStoredFile(String(result.downloadUrl));
    } finally {
      if (originalProxy === undefined) delete process.env.HTTPS_PROXY;
      else process.env.HTTPS_PROXY = originalProxy;
    }
  });

  test('trabalho de download desconhecido devolve 404 para GET e DELETE', async () => {
    const { apiKey, userAgent } = makeUser();
    const getReq = jobRequest('/api/jobs/inexistente', 'GET', apiKey, userAgent);
    await expect(getJobRoute(getReq, new URL(getReq.url))).rejects.toMatchObject({ statusCode: 404 });
    const delReq = jobRequest('/api/jobs/inexistente', 'DELETE', apiKey, userAgent);
    await expect(cancelJobRoute(delReq, new URL(delReq.url))).rejects.toMatchObject({ statusCode: 404 });
  });

  test('consulta de status de download não consome cota do plano', async () => {
    const { apiKey, userAgent } = makeUser();
    const getReq = jobRequest('/api/jobs/inexistente', 'GET', apiKey, userAgent);
    await expect(getJobRoute(getReq, new URL(getReq.url))).rejects.toMatchObject({ statusCode: 404 });
    expect(db.findByApiKey(apiKey)?.dailyRequests).toBe(0);
  });
});

describe('endpoint único de trabalhos (/api/jobs)', () => {
  test('GET /api/jobs lista só os trabalhos do próprio usuário, mais recentes primeiro, sem consumir cota', async () => {
    const ownerA = makeUser();
    const ownerB = makeUser();
    mockFetch(async () => fixtureResponse());
    const submit = async (owner: { apiKey: string; userAgent: string }, seed: number): Promise<string> => {
      const response = await submitJobRoute(
        jobRequest('/api/jobs', 'POST', owner.apiKey, owner.userAgent, { type: 'image', prompt: `lista ${seed}`, seed })
      );
      const data = (await response.json()) as { job: Record<string, unknown> };
      return String(data.job.id);
    };
    const firstId = await submit(ownerA, 401);
    const secondId = await submit(ownerA, 402);
    const otherId = await submit(ownerB, 403);

    const listReq = jobRequest('/api/jobs', 'GET', ownerA.apiKey, ownerA.userAgent);
    const listResponse = await listJobsRoute(listReq, new URL(listReq.url));
    expect(listResponse.status).toBe(200);
    const listBody = await listResponse.text();
    expect(listBody).not.toContain('"progress"');
    expect(listBody).not.toContain('"percent"');
    expect(listBody).not.toContain('"eta"');
    const listData = JSON.parse(listBody) as { jobs: Array<Record<string, unknown>> };
    expect(listData.jobs.map((job) => job.id)).toEqual([secondId, firstId]);
    expect(listData.jobs.some((job) => job.id === otherId)).toBe(false);
    // Listar não consome: só os 2 POSTs de A foram cobrados.
    expect(db.findByApiKey(ownerA.apiKey)?.dailyRequests).toBe(2);

    const limitedReq = jobRequest('/api/jobs?limit=1', 'GET', ownerA.apiKey, ownerA.userAgent);
    const limitedData = (await (await listJobsRoute(limitedReq, new URL(limitedReq.url))).json()) as {
      jobs: Array<Record<string, unknown>>;
    };
    expect(limitedData.jobs.map((job) => job.id)).toEqual([secondId]);

    for (const [owner, jobId] of [[ownerA, firstId], [ownerA, secondId], [ownerB, otherId]] as const) {
      const job = await pollJob(jobId, owner.apiKey, owner.userAgent, (j) => j.status === 'succeeded' || j.status === 'failed');
      expect(job.status).toBe('succeeded');
      cleanupStoredFile(String((job.result as Record<string, unknown>).imageUrl));
    }
  });

  test('limit inválido devolve 422 sem consumir cota', async () => {
    const { apiKey, userAgent } = makeUser();
    for (const query of ['limit=0', 'limit=51', 'limit=abc', 'limit=1.5', 'limit=-1']) {
      const req = jobRequest(`/api/jobs?${query}`, 'GET', apiKey, userAgent);
      await expect(listJobsRoute(req, new URL(req.url))).rejects.toMatchObject({ statusCode: 422 });
    }
    const okReq = jobRequest('/api/jobs?limit=50', 'GET', apiKey, userAgent);
    expect((await listJobsRoute(okReq, new URL(okReq.url))).status).toBe(200);
    expect(db.findByApiKey(apiKey)?.dailyRequests).toBe(0);
  });

  test('type inválido ou ausente e prompt ausente devolvem 422 sem consumir nem enfileirar', async () => {
    const { apiKey, userAgent } = makeUser();
    for (const body of [
      { prompt: 'sem type' },
      { type: 'video', prompt: 'type errado' },
      { type: 'image' },
      { type: 'download', url: 'https://example.com/x' }
    ]) {
      await expect(submitJobRoute(jobRequest('/api/jobs', 'POST', apiKey, userAgent, body))).rejects.toMatchObject({
        statusCode: 422
      });
    }
    expect(db.findByApiKey(apiKey)?.dailyRequests).toBe(0);
    const listReq = jobRequest('/api/jobs', 'GET', apiKey, userAgent);
    const listData = (await (await listJobsRoute(listReq, new URL(listReq.url))).json()) as { jobs: unknown[] };
    expect(listData.jobs).toHaveLength(0);
  });

  test('type "image-generation" é aceito como alias de "image"', async () => {
    const { apiKey, userAgent } = makeUser();
    mockFetch(async () => fixtureResponse());
    const response = await submitJobRoute(
      jobRequest('/api/jobs', 'POST', apiKey, userAgent, { type: 'image-generation', prompt: 'alias', seed: 404 })
    );
    expect(response.status).toBe(202);
    const data = (await response.json()) as { job: Record<string, unknown> };
    expect(data.job.type).toBe('image-generation');
    const job = await pollJob(String(data.job.id), apiKey, userAgent, (j) => j.status === 'succeeded' || j.status === 'failed');
    expect(job.status).toBe('succeeded');
    cleanupStoredFile(String((job.result as Record<string, unknown>).imageUrl));
  });

  test('rotação de chave não perde os trabalhos (dono é o usuário, não a chave)', async () => {
    const owner = makeUser();
    mockFetch(async () => fixtureResponse());
    const response = await submitJobRoute(
      jobRequest('/api/jobs', 'POST', owner.apiKey, owner.userAgent, { type: 'image', prompt: 'rotação', seed: 405 })
    );
    const data = (await response.json()) as { job: Record<string, unknown> };
    const rotatedKey = `test-image-jobs-rotated-${randomUUID()}`;
    const current = db.findById(owner.id);
    expect(current).toBeDefined();
    await db.addUser({ ...(current as User), apiKey: rotatedKey, token: rotatedKey });

    const getReq = jobRequest(`/api/jobs/${String(data.job.id)}`, 'GET', rotatedKey, owner.userAgent);
    const getData = (await (await getJobRoute(getReq, new URL(getReq.url))).json()) as { job: Record<string, unknown> };
    expect(getData.job.id).toBe(data.job.id);
    const listReq = jobRequest('/api/jobs', 'GET', rotatedKey, owner.userAgent);
    const listData = (await (await listJobsRoute(listReq, new URL(listReq.url))).json()) as {
      jobs: Array<Record<string, unknown>>;
    };
    expect(listData.jobs.map((job) => job.id)).toContain(data.job.id);

    const job = await pollJob(String(data.job.id), rotatedKey, owner.userAgent, (j) => j.status === 'succeeded' || j.status === 'failed');
    expect(job.status).toBe('succeeded');
    cleanupStoredFile(String((job.result as Record<string, unknown>).imageUrl));
  });

  test('cancelar pela rota única devolve cancelled e não consome cota', async () => {
    const { apiKey, userAgent } = makeUser();
    let release!: () => void;
    const gate = new Promise<Response>((resolve) => {
      release = () => resolve(fixtureResponse());
    });
    mockFetch(async () => gate);
    const first = await submitJobRoute(
      jobRequest('/api/jobs', 'POST', apiKey, userAgent, { type: 'image', prompt: 'cancelar 1', seed: 406 })
    );
    const firstData = (await first.json()) as { job: Record<string, unknown> };
    const second = await submitJobRoute(
      jobRequest('/api/jobs', 'POST', apiKey, userAgent, { type: 'image', prompt: 'cancelar 2', seed: 407 })
    );
    const secondData = (await second.json()) as { job: Record<string, unknown> };
    expect(db.findByApiKey(apiKey)?.dailyRequests).toBe(2);
    const cancelReq = jobRequest(`/api/jobs/${String(secondData.job.id)}`, 'DELETE', apiKey, userAgent);
    const cancelled = (await (await cancelJobRoute(cancelReq, new URL(cancelReq.url))).json()) as {
      job: Record<string, unknown>;
    };
    expect(cancelled.job.status).toBe('cancelled');
    expect(db.findByApiKey(apiKey)?.dailyRequests).toBe(2);
    release();
    const job = await pollJob(String(firstData.job.id), apiKey, userAgent, (j) => j.status === 'succeeded' || j.status === 'failed');
    cleanupStoredFile(String((job.result as Record<string, unknown>).imageUrl));
  });

  test('rotas antigas por recurso respondem 410 apontando para POST /api/jobs', async () => {
    const { apiKey, userAgent } = makeUser();
    for (const [method, path] of [
      ['POST', '/api/ai/image/jobs'],
      ['GET', '/api/ai/image/jobs/algum-id'],
      ['DELETE', '/api/ai/image/jobs/algum-id'],
      ['POST', '/api/download/jobs'],
      ['GET', '/api/download/jobs/algum-id'],
      ['DELETE', '/api/download/jobs/algum-id']
    ] as const) {
      const req = jobRequest(path, method, apiKey, userAgent, method === 'POST' ? { prompt: 'x' } : undefined);
      let caught: unknown;
      try {
        await router(req);
      } catch (error) {
        caught = error;
      }
      expect(caught).toMatchObject({ statusCode: 410 });
      expect(String((caught as Error).message)).toContain('POST /api/jobs');
    }
    // 410 não consome cota.
    expect(db.findByApiKey(apiKey)?.dailyRequests).toBe(0);
  });
});
