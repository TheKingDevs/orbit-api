import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, unlinkSync } from 'fs';
import { join } from 'path';
import { randomUUID } from 'crypto';
import { imageGenerationRoute } from '@routes/api/ai/image';
import { getJobRoute } from '@routes/api/jobs';
import { resetImageGenerationPacing } from '@services/imageGeneration.service';
import { db } from '@utils/db.util';
import type { User } from '@models/User';

const originalFetch = globalThis.fetch;
const originalMinInterval = process.env.IMAGE_GEN_MIN_INTERVAL_MS;

const FIXTURE_PATH = join(import.meta.dir, '..', '..', 'image-generation-fixture.jpg');

let fixtureBytes: Buffer;
let apiKey: string;
let userAgent: string;

// Cada teste usa uma chave própria: o limite de autenticação é por chave e
// a suíte inteira compartilha a chave semeada, o que derrubaria os testes
// com 429 quando rodados juntos.
beforeEach(async () => {
  const id = `image-test-${randomUUID()}`;
  const user: User = {
    id,
    email: `${id}@example.test`,
    apiKey: `test-image-${randomUUID()}`,
    token: randomUUID(),
    plan: 'free',
    role: 'public',
    dailyRequests: 0,
    lastResetDate: new Date().toISOString().split('T')[0],
    monthlyRequests: 0,
    lastMonthlyResetMonth: new Date().toISOString().slice(0, 7),
    violationCount: 0
  };
  await db.addUser(user);
  apiKey = user.apiKey as string;
  // Impressão digital distinta por teste: o limite anti-DDoS é por
  // impressão (IP + user-agent + idioma + encoding) e a suíte inteira
  // compartilha a mesma quando os headers não variam.
  userAgent = `image-generation-test/${randomUUID()}`;
});

function imageRequest(body: Record<string, unknown>): Request {
  return new Request('http://localhost:3101/api/ai/image', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-apikey': apiKey, 'user-agent': userAgent },
    body: JSON.stringify(body)
  });
}

function mockFetch(handler: (url: string) => Promise<Response>): void {
  globalThis.fetch = (async (url: string | URL) => handler(String(url))) as unknown as typeof fetch;
}

function fixtureResponse(): Response {
  return new Response(fixtureBytes, { headers: { 'content-type': 'image/jpeg' } });
}

async function storedDimensions(imageUrl: string): Promise<{ width: number; height: number }> {
  const filename = imageUrl.split('/storage/')[1].split('?')[0];
  const filePath = join(process.cwd(), 'storage', filename);
  expect(existsSync(filePath)).toBe(true);
  const proc = Bun.spawn(['ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', filePath], {
    stdout: 'pipe',
    stderr: 'pipe'
  });
  const stdout = await new Response(proc.stdout).text();
  await proc.exited;
  const [width, height] = stdout.trim().split(',').map(Number);
  unlinkSync(filePath);
  return { width, height };
}

beforeAll(async () => {
  // Fixture 512x512 gerada localmente (sem serviço externo): o corte da
  // marca remove 64 px da base, então a saída deve ser 512x448.
  const proc = Bun.spawn(
    ['ffmpeg', '-y', '-nostdin', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=0xE08A2E:s=512x512:d=1', '-frames:v', '1', FIXTURE_PATH],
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

afterEach(() => {
  globalThis.fetch = originalFetch;
  resetImageGenerationPacing();
  if (originalMinInterval === undefined) delete process.env.IMAGE_GEN_MIN_INTERVAL_MS;
  else process.env.IMAGE_GEN_MIN_INTERVAL_MS = originalMinInterval;
});

describe('geração de imagem síncrona', () => {
  test('devolve a imagem sem a faixa da marca e com as dimensões finais', async () => {
    process.env.IMAGE_GEN_MIN_INTERVAL_MS = '0';
    mockFetch(async () => fixtureResponse());
    const response = await imageGenerationRoute(imageRequest({ prompt: 'uma raposa na floresta', seed: 42 }));
    expect(response.status).toBe(200);
    const data = (await response.json()) as Record<string, unknown>;
    expect(data.success).toBe(true);
    expect(typeof data.imageUrl).toBe('string');
    expect(String(data.imageUrl)).toContain('/storage/');
    expect(data.width).toBe(512);
    expect(data.height).toBe(448);
    expect(data.seed).toBe(42);
    const dims = await storedDimensions(String(data.imageUrl));
    expect(dims).toEqual({ width: 512, height: 448 });
  });

  test('gera seed quando não informado', async () => {
    process.env.IMAGE_GEN_MIN_INTERVAL_MS = '0';
    mockFetch(async () => fixtureResponse());
    const response = await imageGenerationRoute(imageRequest({ prompt: 'uma raposa na floresta' }));
    const data = (await response.json()) as Record<string, unknown>;
    expect(typeof data.seed).toBe('number');
  });

  test('retenta uma vez em 402 do limite gratuito e devolve a imagem', async () => {
    process.env.IMAGE_GEN_MIN_INTERVAL_MS = '0';
    let calls = 0;
    mockFetch(async () => {
      calls += 1;
      if (calls === 1) {
        return Response.json(
          { error: { message: 'Free limit reached: 1 image every 45 seconds per IP. Retry after 0s' } },
          { status: 402, headers: { 'content-type': 'application/json' } }
        );
      }
      return fixtureResponse();
    });
    const response = await imageGenerationRoute(imageRequest({ prompt: 'uma raposa na floresta', seed: 7 }));
    expect(response.status).toBe(200);
    expect(calls).toBe(2);
    const data = (await response.json()) as Record<string, unknown>;
    await storedDimensions(String(data.imageUrl));
  });

  test('serializa gerações respeitando o intervalo mínimo', async () => {
    process.env.IMAGE_GEN_MIN_INTERVAL_MS = '300';
    mockFetch(async () => fixtureResponse());
    const started = Date.now();
    const first = await imageGenerationRoute(imageRequest({ prompt: 'primeira', seed: 1 }));
    const firstData = (await first.json()) as Record<string, unknown>;
    await storedDimensions(String(firstData.imageUrl));
    const second = await imageGenerationRoute(imageRequest({ prompt: 'segunda', seed: 2 }));
    expect(second.status).toBe(200);
    // O intervalo é medido do início de uma geração ao início da próxima:
    // duas gerações seguidas levam pelo menos um intervalo inteiro.
    expect(Date.now() - started).toBeGreaterThanOrEqual(300);
    const secondData = (await second.json()) as Record<string, unknown>;
    await storedDimensions(String(secondData.imageUrl));
  });

  test('rejeita prompt ausente, modelo inválido e campos do contrato antigo', async () => {
    process.env.IMAGE_GEN_MIN_INTERVAL_MS = '0';
    mockFetch(async () => fixtureResponse());
    await expect(imageGenerationRoute(imageRequest({}))).rejects.toMatchObject({ statusCode: 422 });
    await expect(imageGenerationRoute(imageRequest({ prompt: 'x', model: 'gpt-image' }))).rejects.toMatchObject({
      statusCode: 422
    });
    await expect(imageGenerationRoute(imageRequest({ prompt: 'x', negative_prompt: 'texto' }))).rejects.toMatchObject({
      statusCode: 422
    });
    await expect(imageGenerationRoute(imageRequest({ prompt: 'x', steps: 20 }))).rejects.toMatchObject({ statusCode: 422 });
    await expect(imageGenerationRoute(imageRequest({ prompt: 'x', width: 32 }))).rejects.toMatchObject({ statusCode: 422 });
  });

  test('resposta sem imagem do serviço vira 502', async () => {
    process.env.IMAGE_GEN_MIN_INTERVAL_MS = '0';
    mockFetch(async () => new Response('{}', { headers: { 'content-type': 'application/json' } }));
    await expect(imageGenerationRoute(imageRequest({ prompt: 'x' }))).rejects.toMatchObject({ statusCode: 502 });
  });

  test('limite do provedor vira mensagem em português, sem texto cru nem endereço de rede', async () => {
    process.env.IMAGE_GEN_MIN_INTERVAL_MS = '0';
    // O provedor responde em inglês, com endereço de rede e a espera
    // real: só a espera pode chegar ao usuário, traduzida.
    mockFetch(async () => new Response(
      JSON.stringify({ error: { message: 'Rate limit exceeded for IP 203.0.113.9. Retry after 1s.' } }),
      { status: 429, headers: { 'content-type': 'application/json' } }
    ));
    const error = await imageGenerationRoute(imageRequest({ prompt: 'x' })).catch((e) => e);
    expect(error.statusCode).toBe(429);
    expect(error.message).toContain('Aguarde 1 segundo');
    expect(error.message).not.toContain('203.0.113.9');
    expect(error.message).not.toContain('Rate limit');
  });

  test('erro qualquer do provedor não repassa o texto cru', async () => {
    process.env.IMAGE_GEN_MIN_INTERVAL_MS = '0';
    mockFetch(async () => new Response(
      JSON.stringify({ error: { message: 'Upstream exploded at 203.0.113.9' } }),
      { status: 400, headers: { 'content-type': 'application/json' } }
    ));
    const error = await imageGenerationRoute(imageRequest({ prompt: 'x' })).catch((e) => e);
    expect(error.statusCode).toBe(502);
    expect(error.message).toBe('Não foi possível gerar a imagem agora. Tente novamente mais tarde.');
  });

  test('trabalho desconhecido no endpoint único devolve 404', async () => {
    const req = new Request('http://localhost:3101/api/jobs/inexistente', {
      headers: { 'x-apikey': apiKey, 'user-agent': userAgent }
    });
    await expect(getJobRoute(req, new URL(req.url))).rejects.toMatchObject({ statusCode: 404 });
  });
});
