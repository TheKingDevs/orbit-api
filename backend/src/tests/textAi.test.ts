import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { askTextAi, resetTextAiStateForTests } from '@services/textAi.service';
import { legacyTextAiRoute } from '@routes/api/ai/texto';

const originalFetch = globalThis.fetch;
const ENV_KEYS = [
  'OPENCODE_APIKEY2', 'OPENCODE_API_KEY', 'OPENCODE_ZEN_API_KEY',
  'OPENROUTER_APIKEY', 'OPENROUTER_API_KEY', 'PUBLIC_BASE_URL'
] as const;
const originalEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));

interface SeenCall { url: string; model: string; authorization: string | null }

function mockFetch(handler: (call: SeenCall, index: number) => Promise<Response>): SeenCall[] {
  const seen: SeenCall[] = [];
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const call: SeenCall = {
      url: String(url),
      model: JSON.parse(String(init?.body)).model,
      authorization: new Headers(init?.headers).get('authorization')
    };
    seen.push(call);
    return handler(call, seen.length - 1);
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

describe('IA de texto: cadeia primária e reserva', () => {
  test('primário responde e a reserva não é chamada', async () => {
    process.env.OPENCODE_APIKEY2 = 'chave-primaria-teste';
    process.env.OPENROUTER_APIKEY = 'chave-reserva-teste';
    const seen = mockFetch(async () => chatResponse('olá mundo'));
    expect(await askTextAi('Diga olá')).toBe('olá mundo');
    expect(seen.length).toBe(1);
    expect(seen[0].model).toBe('deepseek-v4.1-flash-free');
    expect(seen[0].authorization).toBe('Bearer chave-primaria-teste');
  });

  test('perfil equilibrado inverte a ordem dos modelos primários', async () => {
    process.env.OPENCODE_API_KEY = 'chave-primaria-teste';
    const seen = mockFetch(async () => chatResponse('resposta equilibrada'));
    await askTextAi('Diga olá', 'equilibrado');
    expect(seen[0].model).toBe('hy4-flash-free');
  });

  test('limite no primário cai para o segundo modelo e depois para a reserva', async () => {
    process.env.OPENCODE_APIKEY2 = 'chave-primaria-teste';
    process.env.OPENROUTER_API_KEY = 'chave-reserva-teste';
    const seen = mockFetch(async (_call, index) =>
      index < 2 ? new Response('rate limited', { status: 429 }) : chatResponse('resposta da reserva'));
    expect(await askTextAi('Diga olá')).toBe('resposta da reserva');
    expect(seen.map(c => c.model)).toEqual(['deepseek-v4.1-flash-free', 'hy4-flash-free', 'openrouter/free']);
    expect(seen[2].authorization).toBe('Bearer chave-reserva-teste');
  });

  test('só com a chave reserva, ela responde direto', async () => {
    process.env.OPENROUTER_APIKEY = 'chave-reserva-teste';
    const seen = mockFetch(async () => chatResponse('resposta da reserva'));
    expect(await askTextAi('Diga olá')).toBe('resposta da reserva');
    expect(seen.length).toBe(1);
    expect(seen[0].model).toBe('openrouter/free');
  });

  test('sem nenhuma chave, erro honesto de configuração sem chamar a rede', async () => {
    const seen = mockFetch(async () => chatResponse('não deveria chamar'));
    await expect(askTextAi('Diga olá')).rejects.toThrow('não está configurada');
    expect(seen.length).toBe(0);
  });

  test('fonte no limite entra em pausa respeitando o tempo informado', async () => {
    process.env.OPENCODE_APIKEY2 = 'chave-primaria-teste';
    process.env.OPENROUTER_APIKEY = 'chave-reserva-teste';
    const seen = mockFetch(async call =>
      call.model === 'deepseek-v4.1-flash-free'
        ? new Response('rate limited', { status: 429, headers: { 'retry-after': '120' } })
        : chatResponse('resposta ok'));
    await askTextAi('Primeira pergunta');
    const afterFirst = seen.length;
    expect(await askTextAi('Segunda pergunta diferente')).toBe('resposta ok');
    expect(seen.length).toBe(afterFirst + 1);
    expect(seen[seen.length - 1].model).toBe('hy4-flash-free');
  });

  test('recusa de acesso no primário pausa a fonte e a reserva assume', async () => {
    process.env.OPENCODE_APIKEY2 = 'chave-primaria-teste';
    process.env.OPENROUTER_APIKEY = 'chave-reserva-teste';
    const seen = mockFetch(async call =>
      call.model !== 'openrouter/free'
        ? new Response('forbidden', { status: 403 })
        : chatResponse('resposta da reserva'));
    expect(await askTextAi('Primeira pergunta')).toBe('resposta da reserva');
    const afterFirst = seen.length;
    expect(await askTextAi('Segunda pergunta diferente')).toBe('resposta da reserva');
    expect(seen.length).toBe(afterFirst + 1);
    expect(seen[seen.length - 1].model).toBe('openrouter/free');
  });

  test('pergunta repetida é servida do cache sem nova chamada externa', async () => {
    process.env.OPENCODE_APIKEY2 = 'chave-primaria-teste';
    const seen = mockFetch(async () => chatResponse('resposta em cache'));
    expect(await askTextAi('Pergunta repetida?')).toBe('resposta em cache');
    expect(await askTextAi('Pergunta repetida?')).toBe('resposta em cache');
    expect(seen.length).toBe(1);
  });

  test('pedidos idênticos simultâneos são deduplicados', async () => {
    process.env.OPENCODE_APIKEY2 = 'chave-primaria-teste';
    const seen = mockFetch(async () => {
      await new Promise(resolve => setTimeout(resolve, 30));
      return chatResponse('resposta única');
    });
    const [a, b] = await Promise.all([askTextAi('Pergunta simultânea?'), askTextAi('Pergunta simultânea?')]);
    expect(a).toBe('resposta única');
    expect(b).toBe('resposta única');
    expect(seen.length).toBe(1);
  });

  test('todas as fontes no limite viram erro de limite com tempo de espera', async () => {
    process.env.OPENCODE_APIKEY2 = 'chave-primaria-teste';
    process.env.OPENROUTER_APIKEY = 'chave-reserva-teste';
    mockFetch(async () => new Response('rate limited', { status: 429, headers: { 'retry-after': '90' } }));
    const error = await askTextAi('Diga olá').catch((e: unknown) => e);
    expect((error as Error).message).toContain('limite gratuito');
    expect((error as { statusCode?: number }).statusCode).toBe(429);
    expect((error as { retryAfterSeconds?: number }).retryAfterSeconds).toBe(90);
  });

  test('recusa de acesso em todas as fontes não vira erro de limite', async () => {
    process.env.OPENCODE_APIKEY2 = 'chave-primaria-teste';
    process.env.OPENROUTER_APIKEY = 'chave-reserva-teste';
    const seen = mockFetch(async () => new Response('forbidden', { status: 403 }));
    const error = await askTextAi('Diga olá').catch((e: unknown) => e);
    expect((error as Error).message).toContain('indisponível');
    expect((error as Error).message).not.toContain('limite');
    expect((error as { statusCode?: number }).statusCode).toBe(503);
    // Com as fontes em pausa por acesso, a próxima chamada também não
    // pode dizer que o limite foi atingido nem repetir a rede.
    const callsAfterFirst = seen.length;
    const second = await askTextAi('Outra pergunta').catch((e: unknown) => e);
    expect((second as Error).message).not.toContain('limite');
    expect((second as { statusCode?: number }).statusCode).toBe(503);
    expect(seen.length).toBe(callsAfterFirst);
  });

  test('modelo fora da lista pausa e a reserva responde', async () => {
    process.env.OPENCODE_APIKEY2 = 'chave-primaria-teste';
    process.env.OPENROUTER_APIKEY = 'chave-reserva-teste';
    const seen = mockFetch(async call =>
      call.model === 'openrouter/free'
        ? chatResponse('resposta da reserva')
        : new Response('model not found', { status: 404 }));
    expect(await askTextAi('Primeira pergunta')).toBe('resposta da reserva');
    const afterFirst = seen.length;
    expect(await askTextAi('Segunda pergunta diferente')).toBe('resposta da reserva');
    expect(seen.length).toBe(afterFirst + 1);
    expect(seen[seen.length - 1].model).toBe('openrouter/free');
  });

  test('limite real misturado com recusa continua sendo erro de limite', async () => {
    process.env.OPENCODE_APIKEY2 = 'chave-primaria-teste';
    process.env.OPENROUTER_APIKEY = 'chave-reserva-teste';
    mockFetch(async call =>
      call.model === 'openrouter/free'
        ? new Response('rate limited', { status: 429, headers: { 'retry-after': '45' } })
        : new Response('forbidden', { status: 403 }));
    const error = await askTextAi('Diga olá').catch((e: unknown) => e);
    expect((error as Error).message).toContain('limite gratuito');
    expect((error as { statusCode?: number }).statusCode).toBe(429);
    expect((error as { retryAfterSeconds?: number }).retryAfterSeconds).toBe(45);
  });

  test('falha de rede em todas as fontes vira erro honesto, sem texto inventado', async () => {
    process.env.OPENROUTER_APIKEY = 'chave-reserva-teste';
    mockFetch(async () => { throw new Error('network down'); });
    await expect(askTextAi('Diga olá')).rejects.toThrow('indisponível');
  });

  test('resposta só com raciocínio não vaza e cai para a próxima fonte', async () => {
    process.env.OPENCODE_APIKEY2 = 'chave-primaria-teste';
    let calls = 0;
    mockFetch(async () => {
      calls += 1;
      if (calls === 1) {
        return Response.json({ choices: [{ message: { content: '', reasoning: 'pensamento interno' } }] });
      }
      return chatResponse('resposta final');
    });
    expect(await askTextAi('Diga olá')).toBe('resposta final');
    expect(calls).toBe(2);
  });
});

describe('endereços antigos da IA de texto', () => {
  test('respondem 410 orientando a migração', () => {
    let error: unknown;
    try { legacyTextAiRoute(); } catch (e) { error = e; }
    expect((error as { statusCode?: number }).statusCode).toBe(410);
    expect((error as Error).message).toContain('/api/ai/texto');
  });
});
