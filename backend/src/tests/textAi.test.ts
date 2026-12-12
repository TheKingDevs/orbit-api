import { afterEach, describe, expect, test } from 'bun:test';
import { devWorldBRService } from '@services/devworldbr.service';

const originalFetch = globalThis.fetch;
const ENV_KEYS = ['PROVIDER_API_KEY', 'TEXT_AI_API_KEY', 'IMAGE_GEN_API_KEY'] as const;
const originalEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));

function mockFetch(handler: (url: string, init?: RequestInit) => Promise<Response>): string[] {
  const seen: string[] = [];
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    seen.push(String(url));
    return handler(String(url), init);
  }) as unknown as typeof fetch;
  return seen;
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const key of ENV_KEYS) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
});

describe('IA de texto sem chave do provedor', () => {
  test('sem nenhuma chave usa o nível gratuito e devolve a resposta', async () => {
    for (const key of ENV_KEYS) delete process.env[key];
    const seen = mockFetch(async () => new Response('olá mundo', { status: 200 }));

    const result = await devWorldBRService.gpt('Diga olá');
    expect(result.resposta).toBe('olá mundo');
    expect(seen[0]).toContain('text.pollinations.ai/');
  });

  test('com chave registrada usa o endpoint autenticado', async () => {
    delete process.env.PROVIDER_API_KEY;
    delete process.env.TEXT_AI_API_KEY;
    process.env.IMAGE_GEN_API_KEY = 'chave-de-teste';
    const seenAuth: Array<string | null> = [];
    const seen = mockFetch(async (_url, init) => {
      seenAuth.push(new Headers(init?.headers).get('authorization'));
      return Response.json({ choices: [{ message: { content: 'resposta autenticada' } }] });
    });

    const result = await devWorldBRService.groq('Diga olá');
    expect(result.resposta).toBe('resposta autenticada');
    expect(seen[0]).toContain('/v1/chat/completions');
    expect(seenAuth[0]).toBe('Bearer chave-de-teste');
  });

  test('chave do provedor recusada cai para a IA alternativa', async () => {
    process.env.PROVIDER_API_KEY = 'chave-recusada';
    delete process.env.TEXT_AI_API_KEY;
    delete process.env.IMAGE_GEN_API_KEY;
    const seen = mockFetch(async (url) => {
      if (url.includes('text.pollinations.ai')) return new Response('resposta alternativa', { status: 200 });
      return Response.json({ status: false, code: 'INVALID_API_KEY' }, { status: 401 });
    });

    const result = await devWorldBRService.gemini('Diga olá');
    expect(result.resposta).toBe('resposta alternativa');
    expect(seen.length).toBe(2);
  });

  test('limite gratuito atingido vira erro honesto, sem texto inventado', async () => {
    for (const key of ENV_KEYS) delete process.env[key];
    mockFetch(async () => new Response('Free limit reached', { status: 402 }));

    await expect(devWorldBRService.gpt('Diga olá')).rejects.toThrow('limite gratuito');
  });
});
