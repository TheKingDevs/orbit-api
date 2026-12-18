import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { askTextAi, PROFILE_TIMING, resetTextAiStateForTests } from '@services/textAi.service';
import { legacyTextAiRoute } from '@routes/api/ai/texto';

const originalFetch = globalThis.fetch;
const ENV_KEYS = [
  'OPENROUTER_APIKEY', 'OPENROUTER_API_KEY', 'OPENROUTERAPIKEY', 'OPENROUTER_KEY',
  'PUBLIC_BASE_URL',
  'OVH_AI_ENDPOINTS_ACCESS_TOKEN', 'OVH_APIKEY', 'OVHAPIKEY', 'OVH_ACCESS_TOKEN',
  'OVH_AI_ENDPOINTS_TOKEN', 'OVH_TOKEN',
  'GROQ_API_KEY', 'GROQ_APIKEY', 'GROQAPIKEY', 'GROQ_KEY', 'GROQ_API_TOKEN'
] as const;
const originalEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));

const UNAVAILABLE =
  'A IA de texto está temporariamente indisponível. Tente novamente em instantes.';

interface SeenCall { url: string; model: string; authorization: string | null; body: Record<string, unknown> }

function mockFetch(handler: (call: SeenCall, index: number) => Promise<Response>): SeenCall[] {
  const seen: SeenCall[] = [];
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const call: SeenCall = {
      url: String(url),
      model: body.model as string,
      authorization: new Headers(init?.headers).get('authorization'),
      body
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
    expect(seen[0].model).toBe('Olala-v1.0-mini-7A1B');
    expect(seen[0].authorization).toBeNull();
  });

  test('perfil equilibrado usa modelo gratuito, sem modelo pago na cadeia', async () => {
    const seen = mockFetch(async () => chatResponse('resposta equilibrada'));
    await askTextAi('Diga olá', 'equilibrado');
    // Só os dois modelos gratuitos de conversa/resumo entram; modelo
    // pago anônimo é uma chamada de teste por rede e depois só recusa.
    expect(seen[0].model).toBe('Olala-v1.0-mini-7A1B');
  });

  test('equilibrado tem prazo e tentativa compatíveis com a geração dele', () => {
    // Antes: tentativa de 10s abortava o modelo principal no meio da
    // geração, o hedge entrava aos 5s e o prazo de 15s matava todos.
    const timing = PROFILE_TIMING.equilibrado;
    expect(timing.primaryAttemptMs).toBeGreaterThan(PROFILE_TIMING.rapido.primaryAttemptMs);
    expect(timing.deadlineMs).toBeGreaterThan(PROFILE_TIMING.rapido.deadlineMs);
    // Hedge tardio nos dois perfis: cada modelo lançado consome o
    // ritmo anônimo da rede, mesmo abortado depois.
    expect(timing.hedgeMs).toBeGreaterThanOrEqual(5_000);
    expect(PROFILE_TIMING.rapido.hedgeMs).toBeGreaterThanOrEqual(5_000);
    // O segundo modelo entra com orçamento real até o prazo.
    expect(timing.deadlineMs - timing.hedgeMs).toBeGreaterThanOrEqual(10_000);
    expect(timing.maxOutputTokens).toBeGreaterThan(PROFILE_TIMING.rapido.maxOutputTokens);
  });

  test('fonte escassa recebe teto de saída menor que o do perfil', async () => {
    const seen = mockFetch(async call =>
      call.model === 'openai-fast'
        ? chatResponse('resposta da fonte escassa')
        : new Response('rate limited', { status: 429 }));
    expect(await askTextAi('Diga olá', 'equilibrado')).toBe('resposta da fonte escassa');
    const scarce = seen.find(call => call.model === 'openai-fast');
    expect(scarce?.body.max_tokens).toBe(1_200);
    expect(seen[0].body.max_tokens).toBe(PROFILE_TIMING.equilibrado.maxOutputTokens);
  });

  test('perfil resumo começa pelo modelo feito para resumir', async () => {
    const seen = mockFetch(async () => chatResponse('resumo pronto'));
    await askTextAi('Resuma isto', 'resumo');
    expect(seen[0].model).toBe('Olala-v1.0-summarise');
  });

  test('com chave da fonte europeia, modelo gratuito dela entra autenticado, sem duplicar anônimo', async () => {
    process.env.OVH_AI_ENDPOINTS_ACCESS_TOKEN = 'chave-fonte-teste';
    const seen = mockFetch(async call =>
      call.model === 'openai-fast'
        ? chatResponse('resposta da fonte escassa')
        : new Response('rate limited', { status: 429 }));
    expect(await askTextAi('Diga olá')).toBe('resposta da fonte escassa');
    // Os dois modelos gratuitos, autenticados; nenhuma tentativa
    // anônima dos mesmos modelos queimando o teto da rede.
    expect(seen.slice(0, 2).map(c => c.model)).toEqual([
      'Olala-v1.0-mini-7A1B',
      'Olala-v1.0-summarise'
    ]);
    expect(seen.slice(0, 2).every(c => c.authorization === 'Bearer chave-fonte-teste')).toBe(true);
  });

  test('com chave, a reserva rápida é a primeira: anônimas esgotadas não consomem o orçamento', async () => {
    process.env.GROQ_API_KEY = 'chave-reserva-rapida-teste';
    process.env.OPENROUTER_APIKEY = 'chave-reserva-teste';
    const seen = mockFetch(async call => {
      if (call.model === 'openai/gpt-oss-20b') {
        return chatResponse('resposta da reserva rápida');
      }
      // Fontes anônimas esgotadas e lentas, como na primeira chamada
      // após a subida em rede compartilhada: se a reserva ficasse
      // atrás delas, o orçamento acabaria antes de ela concluir.
      await new Promise(resolve => setTimeout(resolve, 500));
      return new Response('rate limited', { status: 429 });
    });
    const started = performance.now();
    expect(await askTextAi('Diga olá')).toBe('resposta da reserva rápida');
    expect(performance.now() - started).toBeLessThan(300);
    // Nenhuma fonte anônima foi chamada: a autenticada não espera
    // hedge nem orçamento de reserva para entrar.
    expect(seen.map(c => c.model)).toEqual(['openai/gpt-oss-20b']);
    const fast = seen[seen.length - 1];
    expect(fast.authorization).toBe('Bearer chave-reserva-rapida-teste');
    expect(fast.body.reasoning_effort).toBe('low');
  });

  test('reserva rápida com chave falhando, a fonte sem chave assume na mesma chamada', async () => {
    process.env.GROQ_API_KEY = 'chave-reserva-rapida-teste';
    const seen = mockFetch(async call =>
      call.model === 'openai/gpt-oss-20b'
        ? new Response('indisponível', { status: 503 })
        : chatResponse('resposta da fonte sem chave'));
    expect(await askTextAi('Diga olá')).toBe('resposta da fonte sem chave');
    expect(seen.map(c => c.model)).toEqual([
      'openai/gpt-oss-20b',
      'Olala-v1.0-mini-7A1B'
    ]);
  });

  test('reserva rápida no equilibrado usa o modelo maior dela', async () => {
    process.env.GROQ_API_KEY = 'chave-reserva-rapida-teste';
    const seen = mockFetch(async call =>
      call.model === 'openai/gpt-oss-120b'
        ? chatResponse('resposta equilibrada da reserva')
        : new Response('rate limited', { status: 429 }));
    expect(await askTextAi('Diga olá', 'equilibrado')).toBe('resposta equilibrada da reserva');
    expect(seen[seen.length - 1].body.reasoning_effort).toBe('medium');
  });

  test('reserva só usa rotas que não coletam o conteúdo', async () => {
    process.env.OPENROUTER_APIKEY = 'chave-reserva-teste';
    const seen = mockFetch(async call =>
      call.model === 'openrouter/free'
        ? chatResponse('resposta da reserva')
        : new Response('indisponível', { status: 503 }));
    expect(await askTextAi('Diga olá')).toBe('resposta da reserva');
    const reserve = seen[seen.length - 1];
    expect(reserve.body.provider).toEqual({ data_collection: 'deny' });
  });

  test('limite nos modelos cai para a fonte escassa sem chave, antes da reserva', async () => {
    process.env.OPENROUTER_APIKEY = 'chave-reserva-teste';
    const seen = mockFetch(async call =>
      call.model === 'openai-fast'
        ? chatResponse('resposta da fonte escassa')
        : new Response('rate limited', { status: 429 }));
    expect(await askTextAi('Diga olá')).toBe('resposta da fonte escassa');
    expect(seen.map(c => c.model)).toEqual([
      'Olala-v1.0-mini-7A1B',
      'Olala-v1.0-summarise',
      'openai-fast'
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
      if (call.model === 'openai-fast') return chatResponse('resposta da fonte escassa');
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

  test('modelo inicial rotaciona: capacidade é a soma dos modelos', async () => {
    const seen = mockFetch(async () => chatResponse('resposta ok'));
    await askTextAi('Pergunta um');
    await askTextAi('Pergunta dois');
    await askTextAi('Pergunta três');
    await askTextAi('Pergunta quatro');
    expect(seen.map(c => c.model)).toEqual([
      'Olala-v1.0-mini-7A1B',
      'Olala-v1.0-summarise',
      'Olala-v1.0-mini-7A1B',
      'Olala-v1.0-summarise'
    ]);
  });

  test('pedido longo demais pula a fonte escassa e vai para a reserva', async () => {
    process.env.OPENROUTER_APIKEY = 'chave-reserva-teste';
    const seen = mockFetch(async call =>
      call.model === 'openrouter/free'
        ? chatResponse('resposta da reserva')
        : new Response('rate limited', { status: 429 }));
    expect(await askTextAi('a'.repeat(16_000))).toBe('resposta da reserva');
    expect(seen.map(c => c.model)).not.toContain('openai-fast');
  });

  test('fonte no limite entra em pausa respeitando o tempo informado', async () => {
    const seen = mockFetch(async call =>
      call.model === 'Olala-v1.0-mini-7A1B'
        ? new Response('rate limited', { status: 429, headers: { 'retry-after': '120' } })
        : chatResponse('resposta ok'));
    await askTextAi('Primeira pergunta');
    const afterFirst = seen.length;
    expect(await askTextAi('Segunda pergunta diferente')).toBe('resposta ok');
    expect(seen.length).toBe(afterFirst + 1);
    expect(seen[seen.length - 1].model).toBe('Olala-v1.0-summarise');
  });

  test('recusa de acesso pausa a fonte e a próxima assume', async () => {
    const seen = mockFetch(async call =>
      call.model === 'Olala-v1.0-mini-7A1B'
        ? new Response('forbidden', { status: 403 })
        : chatResponse('resposta ok'));
    expect(await askTextAi('Primeira pergunta')).toBe('resposta ok');
    const afterFirst = seen.length;
    expect(await askTextAi('Segunda pergunta diferente')).toBe('resposta ok');
    expect(seen.length).toBe(afterFirst + 1);
    expect(seen[seen.length - 1].model).toBe('Olala-v1.0-summarise');
  });

  test('modelo fora do catálogo pausa e o próximo responde', async () => {
    const seen = mockFetch(async call =>
      call.model === 'Olala-v1.0-mini-7A1B'
        ? new Response('model not found', { status: 404 })
        : chatResponse('resposta ok'));
    expect(await askTextAi('Primeira pergunta')).toBe('resposta ok');
    const afterFirst = seen.length;
    expect(await askTextAi('Segunda pergunta diferente')).toBe('resposta ok');
    expect(seen.length).toBe(afterFirst + 1);
    expect(seen[seen.length - 1].model).toBe('Olala-v1.0-summarise');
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
    // A espera menor é a da janela de um minuto dos modelos sem chave.
    expect((error as { retryAfterSeconds?: number }).retryAfterSeconds).toBe(65);
  });

  test('espera de semanas é teto do período da rede: pausa longa sem repetir a cada minuto', async () => {
    const seen = mockFetch(async () =>
      new Response('rate limited', { status: 429, headers: { 'retry-after': '1189897' } }));
    const error = await askTextAi('Diga olá').catch((e: unknown) => e);
    expect((error as Error).message).toBe(UNAVAILABLE);
    // Espera de semanas não vira "tente em X" para o usuário.
    expect((error as { retryAfterSeconds?: number }).retryAfterSeconds).toBeUndefined();
    const afterFirst = seen.length;
    // Segunda pergunta imediata: fontes em pausa longa, nenhuma
    // chamada de rede repetindo a recusa e somando latência.
    const second = await askTextAi('Outra pergunta').catch((e: unknown) => e);
    expect((second as Error).message).toBe(UNAVAILABLE);
    expect(seen.length).toBe(afterFirst);
  });

  test('fonte escassa recusando o próprio modelo pausa por horas, sem gastar o espaço diário', async () => {
    const seen = mockFetch(async call =>
      call.model === 'openai-fast'
        ? new Response('invalid model', { status: 400 })
        : new Response('rate limited', { status: 429 }));
    const error = await askTextAi('Diga olá').catch((e: unknown) => e);
    expect((error as Error).message).toBe(UNAVAILABLE);
    expect(seen.filter(c => c.model === 'openai-fast').length).toBe(1);
    // Modelos sem chave voltam após a janela do minuto, mas a fonte
    // escassa quebrada não é retestada na pergunta seguinte.
    const afterFirst = seen.length;
    await askTextAi('Outra pergunta').catch(() => undefined);
    expect(seen.slice(afterFirst).map(c => c.model)).not.toContain('openai-fast');
  });

  test('janela abrindo em 1 segundo: espera dentro do pedido e responde', async () => {
    let calls = 0;
    mockFetch(async () => {
      calls += 1;
      // Primeira volta: tudo no limite com espera de 1s. Segunda: ok.
      if (calls <= 3) {
        return new Response('rate limited', { status: 429, headers: { 'retry-after': '1' } });
      }
      return chatResponse('resposta após a janela');
    });
    expect(await askTextAi('Diga olá')).toBe('resposta após a janela');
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

  // Grafias alternativas da mesma chave: o painel pode ter sido
  // preenchido com outra grafia e a chave precisa valer igual.
  test('reserva rápida aceita as grafias alternativas da chave', async () => {
    for (const alias of ['GROQ_APIKEY', 'GROQAPIKEY', 'GROQ_KEY', 'GROQ_API_TOKEN']) {
      resetTextAiStateForTests();
      process.env[alias] = 'chave-alias-teste';
      const seen = mockFetch(async call =>
        call.model === 'openai/gpt-oss-20b'
          ? chatResponse('resposta da reserva rápida')
          : new Response('indisponível', { status: 503 }));
      expect(await askTextAi(`Diga olá ${alias}`)).toBe('resposta da reserva rápida');
      expect(seen[0].model).toBe('openai/gpt-oss-20b');
      expect(seen[0].authorization).toBe('Bearer chave-alias-teste');
      delete process.env[alias];
    }
  });

  test('nome canônico da reserva rápida vence a grafia alternativa', async () => {
    process.env.GROQ_API_KEY = 'chave-canonica-teste';
    process.env.GROQ_KEY = 'chave-alias-teste';
    const seen = mockFetch(async () => chatResponse('resposta da reserva rápida'));
    expect(await askTextAi('Diga olá')).toBe('resposta da reserva rápida');
    expect(seen[0].authorization).toBe('Bearer chave-canonica-teste');
  });

  test('fonte europeia aceita as grafias alternativas da chave', async () => {
    for (const alias of ['OVH_APIKEY', 'OVHAPIKEY', 'OVH_ACCESS_TOKEN', 'OVH_AI_ENDPOINTS_TOKEN', 'OVH_TOKEN']) {
      resetTextAiStateForTests();
      process.env[alias] = 'chave-alias-teste';
      const seen = mockFetch(async () => chatResponse('resposta autenticada'));
      expect(await askTextAi(`Diga olá ${alias}`)).toBe('resposta autenticada');
      expect(seen[0].model).toBe('Olala-v1.0-mini-7A1B');
      expect(seen[0].authorization).toBe('Bearer chave-alias-teste');
      delete process.env[alias];
    }
  });

  test('reserva de teto pequeno aceita as grafias alternativas da chave', async () => {
    for (const alias of ['OPENROUTER_API_KEY', 'OPENROUTERAPIKEY', 'OPENROUTER_KEY']) {
      resetTextAiStateForTests();
      process.env[alias] = 'chave-alias-teste';
      const seen = mockFetch(async call =>
        call.model === 'openrouter/free'
          ? chatResponse('resposta da reserva')
          : new Response('indisponível', { status: 503 }));
      expect(await askTextAi(`Diga olá ${alias}`)).toBe('resposta da reserva');
      const reserve = seen[seen.length - 1];
      expect(reserve.model).toBe('openrouter/free');
      expect(reserve.authorization).toBe('Bearer chave-alias-teste');
      delete process.env[alias];
    }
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
