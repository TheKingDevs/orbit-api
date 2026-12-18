import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { askTextAi, resetTextAiStateForTests } from '@services/textAi.service';
import { legacyTextAiRoute } from '@routes/api/ai/texto';

const originalFetch = globalThis.fetch;
const ENV_KEYS = ['OPENROUTER_APIKEY', 'OPENROUTER_API_KEY', 'PUBLIC_BASE_URL'] as const;
const originalEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));

const UNAVAILABLE =
  'A IA de texto está temporariamente indisponível. Tente novamente em instantes.';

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

describe('IA de texto: cadeia sem chave', () => {
  test('sem chave nenhuma, o primeiro modelo sem chave responde sem autenticação', async () => {
    const seen = mockFetch(async () => chatResponse('olá mundo'));
    expect(await askTextAi('Diga olá')).toBe('olá mundo');
    expect(seen.length).toBe(1);
    expect(seen[0].model).toBe('Qwen3.5-9B');
    expect(seen[0].authorization).toBeNull();
  });

  test('perfil equilibrado começa pelo modelo maior', async () => {
    const seen = mockFetch(async () => chatResponse('resposta equilibrada'));
    await askTextAi('Diga olá', 'equilibrado');
    expect(seen[0].model).toBe('Meta-Llama-3_3-70B-Instruct');
  });

  test('limite nos modelos cai para a fonte escassa sem chave, antes da reserva', async () => {
    process.env.OPENROUTER_APIKEY = 'chave-reserva-teste';
    const seen = mockFetch(async call =>
      call.model === 'openai'
        ? chatResponse('resposta da fonte escassa')
        : new Response('rate limited', { status: 429 }));
    expect(await askTextAi('Diga olá')).toBe('resposta da fonte escassa');
    expect(seen.map(c => c.model)).toEqual([
      'Qwen3.5-9B',
      'Mistral-Small-3.2-24B-Instruct-2506',
      'Meta-Llama-3_3-70B-Instruct',
      'gemma-4-26b-a4b',
      'openai'
    ]);
    expect(seen.every(c => c.authorization === null)).toBe(true);
  });

  test('reserva com chave é a última: só entra quando as fontes sem chave falham', async () => {
    process.env.OPENROUTER_API_KEY = 'chave-reserva-teste';
    const seen = mockFetch(async call =>
      call.model === 'openrouter/free'
        ? chatResponse('resposta da reserva')
        : new Response('indisponível', { status: 503 }));
    expect(await askTextAi('Diga olá')).toBe('resposta da reserva');
    expect(seen[seen.length - 1].model).toBe('openrouter/free');
    expect(seen[seen.length - 1].authorization).toBe('Bearer chave-reserva-teste');
    expect(seen.slice(0, -1).every(c => c.authorization === null)).toBe(true);
  });

  test('fonte escassa dentro do espaçamento é pulada sem rede e sem travar', async () => {
    process.env.OPENROUTER_APIKEY = 'chave-reserva-teste';
    const seen = mockFetch(async call => {
      if (call.model === 'openai') return chatResponse('resposta da fonte escassa');
      if (call.model === 'openrouter/free') return chatResponse('resposta da reserva');
      return new Response('rate limited', { status: 429 });
    });
    expect(await askTextAi('Primeira pergunta')).toBe('resposta da fonte escassa');
    const afterFirst = seen.length;
    // Segunda chamada imediata: modelos em pausa e fonte escassa no
    // espaçamento — ela não pode ser chamada de novo; a reserva assume.
    expect(await askTextAi('Segunda pergunta diferente')).toBe('resposta da reserva');
    const secondCalls = seen.slice(afterFirst);
    expect(secondCalls.map(c => c.model)).toEqual(['openrouter/free']);
  });

  test('ritmo local por modelo: terceira chamada no minuto pula o modelo cheio', async () => {
    const seen = mockFetch(async () => chatResponse('resposta ok'));
    await askTextAi('Pergunta um');
    await askTextAi('Pergunta dois');
    await askTextAi('Pergunta três');
    expect(seen.map(c => c.model)).toEqual([
      'Qwen3.5-9B',
      'Qwen3.5-9B',
      'Mistral-Small-3.2-24B-Instruct-2506'
    ]);
  });

  test('pedido longo demais pula a fonte escassa e vai para a reserva', async () => {
    process.env.OPENROUTER_APIKEY = 'chave-reserva-teste';
    const seen = mockFetch(async call =>
      call.model === 'openrouter/free'
        ? chatResponse('resposta da reserva')
        : new Response('rate limited', { status: 429 }));
    expect(await askTextAi('a'.repeat(16_000))).toBe('resposta da reserva');
    expect(seen.map(c => c.model)).not.toContain('openai');
  });

  test('fonte no limite entra em pausa respeitando o tempo informado', async () => {
    const seen = mockFetch(async call =>
      call.model === 'Qwen3.5-9B'
        ? new Response('rate limited', { status: 429, headers: { 'retry-after': '120' } })
        : chatResponse('resposta ok'));
    await askTextAi('Primeira pergunta');
    const afterFirst = seen.length;
    expect(await askTextAi('Segunda pergunta diferente')).toBe('resposta ok');
    expect(seen.length).toBe(afterFirst + 1);
    expect(seen[seen.length - 1].model).toBe('Mistral-Small-3.2-24B-Instruct-2506');
  });

  test('recusa de acesso pausa a fonte e a próxima assume', async () => {
    const seen = mockFetch(async call =>
      call.model === 'Qwen3.5-9B'
        ? new Response('forbidden', { status: 403 })
        : chatResponse('resposta ok'));
    expect(await askTextAi('Primeira pergunta')).toBe('resposta ok');
    const afterFirst = seen.length;
    expect(await askTextAi('Segunda pergunta diferente')).toBe('resposta ok');
    expect(seen.length).toBe(afterFirst + 1);
    expect(seen[seen.length - 1].model).toBe('Mistral-Small-3.2-24B-Instruct-2506');
  });

  test('modelo fora do catálogo pausa e o próximo responde', async () => {
    const seen = mockFetch(async call =>
      call.model === 'Qwen3.5-9B'
        ? new Response('model not found', { status: 404 })
        : chatResponse('resposta ok'));
    expect(await askTextAi('Primeira pergunta')).toBe('resposta ok');
    const afterFirst = seen.length;
    expect(await askTextAi('Segunda pergunta diferente')).toBe('resposta ok');
    expect(seen.length).toBe(afterFirst + 1);
    expect(seen[seen.length - 1].model).toBe('Mistral-Small-3.2-24B-Instruct-2506');
  });

  test('pergunta repetida é servida do cache sem nova chamada externa', async () => {
    const seen = mockFetch(async () => chatResponse('resposta em cache'));
    expect(await askTextAi('Pergunta repetida?')).toBe('resposta em cache');
    expect(await askTextAi('Pergunta repetida?')).toBe('resposta em cache');
    expect(seen.length).toBe(1);
  });

  test('versão de cache diferente não reaproveita resposta da estratégia anterior', async () => {
    const seen = mockFetch(async () => chatResponse('resposta versionada'));
    expect(await askTextAi('Pergunta versionada?', 'resumo', 'resumo-v1')).toBe('resposta versionada');
    expect(await askTextAi('Pergunta versionada?', 'resumo', 'resumo-v1')).toBe('resposta versionada');
    expect(seen.length).toBe(1);
    expect(await askTextAi('Pergunta versionada?', 'resumo', 'resumo-v2')).toBe('resposta versionada');
    expect(seen.length).toBe(2);
  });

  test('pedidos idênticos simultâneos são deduplicados', async () => {
    const seen = mockFetch(async () => {
      await new Promise(resolve => setTimeout(resolve, 30));
      return chatResponse('resposta única');
    });
    const [a, b] = await Promise.all([askTextAi('Pergunta simultânea?'), askTextAi('Pergunta simultânea?')]);
    expect(a).toBe('resposta única');
    expect(b).toBe('resposta única');
    expect(seen.length).toBe(1);
  });

  test('todas as fontes no limite: mensagem profissional com espera real', async () => {
    process.env.OPENROUTER_APIKEY = 'chave-reserva-teste';
    mockFetch(async () => new Response('rate limited', { status: 429, headers: { 'retry-after': '90' } }));
    const error = await askTextAi('Diga olá').catch((e: unknown) => e);
    expect((error as Error).message).toBe(UNAVAILABLE);
    expect((error as Error).message).not.toContain('limite');
    expect((error as Error).message).not.toContain('configurada');
    expect((error as { statusCode?: number }).statusCode).toBe(429);
    expect((error as { retryAfterSeconds?: number }).retryAfterSeconds).toBe(90);
  });

  test('espera absurda informada pela fonte é limitada, não repassada', async () => {
    mockFetch(async () =>
      new Response('rate limited', { status: 429, headers: { 'retry-after': '1189897' } }));
    const error = await askTextAi('Diga olá').catch((e: unknown) => e);
    expect((error as Error).message).toBe(UNAVAILABLE);
    // A fonte de modelos se recupera em minutos: a espera informada é
    // a dela (teto de 5 minutos), não a espera absurda da origem.
    expect((error as { retryAfterSeconds?: number }).retryAfterSeconds).toBe(300);
  });

  test('falha de rede em todas as fontes: mesma mensagem profissional, sem texto inventado', async () => {
    mockFetch(async () => { throw new Error('network down'); });
    const error = await askTextAi('Diga olá').catch((e: unknown) => e);
    expect((error as Error).message).toBe(UNAVAILABLE);
    expect((error as { statusCode?: number }).statusCode).toBe(503);
  });

  test('nenhuma falha fala em limite gratuito nem em configuração', async () => {
    for (const status of [402, 403, 404, 500]) {
      resetTextAiStateForTests();
      mockFetch(async () => new Response('falha', { status }));
      const error = await askTextAi(`Diga olá ${status}`).catch((e: unknown) => e);
      expect((error as Error).message).toBe(UNAVAILABLE);
      expect((error as Error).message).not.toContain('limite gratuito');
      expect((error as Error).message).not.toContain('configurada');
    }
  });

  test('resposta só com raciocínio não vaza e cai para a próxima fonte', async () => {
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

  test('raciocínio embutido no conteúdo é removido antes de entregar', async () => {
    mockFetch(async () => chatResponse('<think>pensamento interno</think>Resposta limpa.'));
    expect(await askTextAi('Diga olá')).toBe('Resposta limpa.');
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
