import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { SummarizationService } from '@services/summarization.service';
import { summarizeLocally } from '@services/localSummary.service';
import { resetTextAiStateForTests } from '@services/textAi.service';

const originalFetch = globalThis.fetch;
const ENV_KEYS = ['OPENCODE_APIKEY2', 'OPENCODE_API_KEY', 'OPENCODE_ZEN_API_KEY', 'OPENROUTER_APIKEY', 'OPENROUTER_API_KEY'] as const;
const originalEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));

const LONG_TEXT = [
  'A cidade anunciou um plano de mobilidade para reduzir o trânsito no centro durante os próximos dois anos.',
  'O plano de mobilidade prevê corredores exclusivos de ônibus nas avenidas principais da cidade.',
  'Moradores reclamam que o trânsito no centro aumentou muito depois das obras na ponte.',
  'A prefeitura afirma que os corredores de ônibus vão reduzir o tempo de viagem dos passageiros.',
  'Comerciantes pedem vagas de estacionamento perto das lojas do centro da cidade.',
  'O plano também inclui ciclovias ligando os bairros ao centro e novas calçadas acessíveis.',
  'Especialistas dizem que corredores exclusivos de ônibus melhoram a mobilidade e reduzem o trânsito.',
  'A primeira etapa do plano de mobilidade começa em março, com orçamento de 40 milhões de reais.',
  'Ônibus elétricos vão circular nos corredores principais a partir do segundo semestre.',
  'A prefeitura promete publicar relatórios mensais sobre o trânsito e o tempo de viagem.'
].join(' ');

beforeEach(() => {
  resetTextAiStateForTests();
  for (const key of ENV_KEYS) delete process.env[key];
});

afterEach(() => {
  resetTextAiStateForTests();
  globalThis.fetch = originalFetch;
  for (const key of ENV_KEYS) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
});

describe('resumo sem chave configurada', () => {
  test('gera no servidor, sem chamar serviço externo', async () => {
    for (const key of ENV_KEYS) delete process.env[key];
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return new Response('limite', { status: 402 });
    }) as unknown as typeof fetch;

    const summary = await SummarizationService.summarize(LONG_TEXT, {
      language: 'pt', style: 'paragraph', length: 'medium'
    });
    expect(fetchCalls).toBe(0);
    expect(summary.length).toBeGreaterThan(80);
    expect(summary.length).toBeLessThan(LONG_TEXT.length);
    expect(summary.toLowerCase()).toContain('mobilidade');
  });

  test('repetições seguidas continuam respondendo (sem cota)', async () => {
    for (const key of ENV_KEYS) delete process.env[key];
    for (let i = 0; i < 30; i += 1) {
      const summary = await SummarizationService.summarize(LONG_TEXT, {
        language: 'pt', style: 'paragraph', length: 'short'
      });
      expect(summary.length).toBeGreaterThan(40);
    }
  });

  test('bullets e tamanhos respeitam as opções', () => {
    const short = summarizeLocally(LONG_TEXT, { language: 'pt', style: 'bullets', length: 'short' });
    const detailed = summarizeLocally(LONG_TEXT, { language: 'pt', style: 'paragraph', length: 'detailed' });
    expect(short.split('\n').every(line => line.startsWith('- '))).toBe(true);
    expect(short.split('\n').length).toBeLessThanOrEqual(2);
    expect(detailed.length).toBeGreaterThan(short.length);
  });

  test('transcrição sem pontuação também resume', () => {
    const transcript = Array.from({ length: 12 }, (_, i) =>
      `na reunião de hoje falamos sobre o lançamento do aplicativo e sobre o prazo da entrega numero ${i} com a equipe de produto`
    ).join(' ');
    const summary = summarizeLocally(transcript, { language: 'pt', style: 'paragraph', length: 'medium' });
    expect(summary.length).toBeGreaterThan(50);
    expect(summary.length).toBeLessThan(transcript.length);
  });
});

describe('resumo com chave configurada', () => {
  test('falha/limite da IA cai para o resumo local, sem erro', async () => {
    process.env.OPENCODE_APIKEY2 = 'chave-teste';
    process.env.OPENROUTER_APIKEY = 'chave-teste-reserva';
    globalThis.fetch = (async () =>
      new Response('limite', { status: 429 })) as unknown as typeof fetch;

    const summary = await SummarizationService.summarize(LONG_TEXT, {
      language: 'pt', style: 'paragraph', length: 'medium'
    });
    expect(summary.toLowerCase()).toContain('mobilidade');
  });

  test('IA respondendo mantém o resumo gerado por ela', async () => {
    process.env.OPENCODE_APIKEY2 = 'chave-teste';
    const models: string[] = [];
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      models.push(JSON.parse(String(init?.body)).model);
      return Response.json({ choices: [{ message: { content: 'Resumo gerado pela IA.' } }] });
    }) as unknown as typeof fetch;

    const summary = await SummarizationService.summarize(LONG_TEXT, {
      language: 'pt', style: 'paragraph', length: 'medium'
    });
    expect(summary).toBe('Resumo gerado pela IA.');
    // Resumo usa o modelo leve primeiro.
    expect(models[0]).toBe('deepseek-v4.1-flash-free');
  });
});
