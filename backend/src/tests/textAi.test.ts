import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { devWorldBRService } from '@services/devworldbr.service';
import { resetTextAiStateForTests } from '@services/textAi.service';

const originalFetch = globalThis.fetch;
const ENV_KEYS = [
  'PROVIDER_API_KEY',
  'TEXT_AI_API_KEY',
  'IMAGE_GEN_API_KEY',
  'GEMINI_API_KEY',
  'GROQ_API_KEY',
  'GEMINI_MODEL',
  'GROQ_MODEL',
  'TEXT_AI_HEDGE_MS'
] as const;
const originalEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));

function mockFetch(handler: (url: string, init?: RequestInit) => Promise<Response>): string[] {
  const seen: string[] = [];
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    seen.push(String(url));
    return handler(String(url), init);
  }) as unknown as typeof fetch;
  return seen;
}

function chatResponse(content: string): Response {
  return Response.json({ choices: [{ message: { content } }] });
}

beforeEach(() => {
  resetTextAiStateForTests();
  for (const key of ENV_KEYS) delete process.env[key];
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  resetTextAiStateForTests();
  for (const key of ENV_KEYS) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
});

describe('IA de texto sem chave do provedor', () => {
  test('sem nenhuma chave usa a fonte gratuita principal e devolve a resposta', async () => {
    const seen = mockFetch(async () => chatResponse('olá mundo'));

    const result = await devWorldBRService.gpt('Diga olá');
    expect(result.resposta).toBe('olá mundo');
    expect(seen.length).toBe(1);
    expect(seen[0]).toContain('/chat/completions');
  });

  test('limite na fonte principal cai para a próxima fonte gratuita', async () => {
    let calls = 0;
    const seen = mockFetch(async () => {
      calls += 1;
      if (calls === 1) return new Response('rate limited', { status: 429 });
      return chatResponse('resposta da reserva');
    });

    const result = await devWorldBRService.gemini('Diga olá');
    expect(result.resposta).toBe('resposta da reserva');
    expect(seen.length).toBe(2);
  });

  test('fonte no limite entra em pausa e é pulada na chamada seguinte', async () => {
    const seen = mockFetch(async url => {
      if (seen.length === 1) return new Response('rate limited', { status: 429 });
      return chatResponse(`resposta ${url.includes('chat/completions') ? 'ok' : '?'}`);
    });

    await devWorldBRService.gpt('Primeira pergunta');
    const callsAfterFirst = seen.length;
    const result = await devWorldBRService.gpt('Segunda pergunta diferente');
    expect(result.resposta).toBe('resposta ok');
    // Segunda chamada vai direto à fonte que respondeu, sem repetir o 429.
    expect(seen.length).toBe(callsAfterFirst + 1);
  });

  test('pergunta repetida é servida do cache sem nova chamada externa', async () => {
    const seen = mockFetch(async () => chatResponse('resposta em cache'));

    const first = await devWorldBRService.groq('Pergunta repetida?');
    const second = await devWorldBRService.groq('Pergunta repetida?');
    expect(first.resposta).toBe('resposta em cache');
    expect(second.resposta).toBe('resposta em cache');
    expect(seen.length).toBe(1);
  });

  test('com chave registrada usa o endpoint autenticado', async () => {
    process.env.IMAGE_GEN_API_KEY = 'chave-de-teste';
    const seenAuth: Array<string | null> = [];
    const seen = mockFetch(async (_url, init) => {
      seenAuth.push(new Headers(init?.headers).get('authorization'));
      return chatResponse('resposta autenticada');
    });

    const result = await devWorldBRService.groq('Diga olá');
    expect(result.resposta).toBe('resposta autenticada');
    expect(seen[0]).toContain('/v1/chat/completions');
    expect(seenAuth[0]).toBe('Bearer chave-de-teste');
  });

  test('chave do modelo pedido tem prioridade sobre as demais', async () => {
    process.env.GEMINI_API_KEY = 'chave-gemini-teste';
    process.env.GROQ_API_KEY = 'chave-groq-teste';
    const models: string[] = [];
    mockFetch(async (_url, init) => {
      models.push(JSON.parse(String(init?.body)).model);
      return chatResponse('resposta do modelo');
    });

    await devWorldBRService.gemini('Diga olá');
    expect(models[0]).toContain('gemini');

    resetTextAiStateForTests();
    await devWorldBRService.groq('Diga olá de novo');
    expect(models[1]).toContain('gpt-oss');
  });

  test('chave registrada recusada cai para a fonte gratuita', async () => {
    process.env.GROQ_API_KEY = 'chave-invalida-teste';
    let calls = 0;
    mockFetch(async () => {
      calls += 1;
      if (calls === 1) return new Response('unauthorized', { status: 401 });
      return chatResponse('resposta gratuita');
    });

    const result = await devWorldBRService.groq('Diga olá');
    expect(result.resposta).toBe('resposta gratuita');
    expect(calls).toBe(2);
  });

  test('provedor principal recusado cai para a IA alternativa', async () => {
    process.env.PROVIDER_API_KEY = 'chave-provedor-teste';
    const seen = mockFetch(async url => {
      if (url.includes('/chat/completions')) return chatResponse('resposta alternativa');
      return Response.json({ status: false, code: 'INVALID_API_KEY' }, { status: 401 });
    });

    const result = await devWorldBRService.gemini('Diga olá');
    expect(result.resposta).toBe('resposta alternativa');
    expect(seen.length).toBe(2);
  });

  test('todas as fontes no limite viram erro honesto, sem texto inventado', async () => {
    mockFetch(async () => new Response('Free limit reached', { status: 402 }));

    await expect(devWorldBRService.gpt('Diga olá')).rejects.toThrow('limite gratuito');
  });

  test('fonte principal lenta dispara a reserva em paralelo (hedge)', async () => {
    process.env.TEXT_AI_HEDGE_MS = '50';
    let calls = 0;
    mockFetch(async () => {
      calls += 1;
      if (calls === 1) {
        await new Promise(resolve => setTimeout(resolve, 1_000));
        return chatResponse('resposta lenta');
      }
      return chatResponse('resposta rápida da reserva');
    });

    const start = performance.now();
    const result = await devWorldBRService.gpt('Pergunta com hedge?');
    expect(result.resposta).toBe('resposta rápida da reserva');
    expect(performance.now() - start).toBeLessThan(600);
    expect(calls).toBe(2);
  });

  test('resposta só com raciocínio não vaza e cai para a próxima fonte', async () => {
    let calls = 0;
    mockFetch(async () => {
      calls += 1;
      if (calls === 1) {
        return Response.json({
          choices: [{ message: { content: '', reasoning: 'pensamento interno' } }]
        });
      }
      return chatResponse('resposta final');
    });

    const result = await devWorldBRService.gpt('Diga olá');
    expect(result.resposta).toBe('resposta final');
    expect(calls).toBe(2);
  });
});
