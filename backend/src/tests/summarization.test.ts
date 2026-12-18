import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { SummarizationService } from '@services/summarization.service';
import { summarizeLocally } from '@services/localSummary.service';
import { resetTextAiStateForTests } from '@services/textAi.service';

const originalFetch = globalThis.fetch;
const ENV_KEYS = ['OPENROUTER_APIKEY', 'OPENROUTER_API_KEY'] as const;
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

describe('resumo sem chave nenhuma', () => {
  test('fontes sem chave indisponíveis caem para o resumo do servidor', async () => {
    for (const key of ENV_KEYS) delete process.env[key];
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return new Response('limite', { status: 402 });
    }) as unknown as typeof fetch;

    const summary = await SummarizationService.summarize(LONG_TEXT, {
      language: 'pt', style: 'paragraph', length: 'medium'
    });
    expect(fetchCalls).toBeGreaterThan(0);
    expect(summary.length).toBeGreaterThan(80);
    expect(summary.length).toBeLessThan(LONG_TEXT.length);
    expect(summary.toLowerCase()).toContain('mobilidade');
  });

  test('repetições seguidas continuam respondendo (sem cota)', async () => {
    for (const key of ENV_KEYS) delete process.env[key];
    globalThis.fetch = (async () =>
      new Response('limite', { status: 429 })) as unknown as typeof fetch;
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

describe('resumo pela IA de texto', () => {
  test('falha/limite da IA cai para o resumo local, sem erro', async () => {
    process.env.OPENROUTER_APIKEY = 'chave-teste-reserva';
    globalThis.fetch = (async () =>
      new Response('limite', { status: 429 })) as unknown as typeof fetch;

    const summary = await SummarizationService.summarize(LONG_TEXT, {
      language: 'pt', style: 'paragraph', length: 'medium'
    });
    expect(summary.toLowerCase()).toContain('mobilidade');
  });

  test('IA sem chave respondendo mantém o resumo gerado por ela', async () => {
    const models: string[] = [];
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      models.push(JSON.parse(String(init?.body)).model);
      return Response.json({ choices: [{ message: { content: 'Resumo gerado pela IA.' } }] });
    }) as unknown as typeof fetch;

    const summary = await SummarizationService.summarize(LONG_TEXT, {
      language: 'pt', style: 'paragraph', length: 'medium'
    });
    expect(summary).toBe('Resumo gerado pela IA.');
    // Resumo usa o modelo feito para resumir primeiro, sem chave.
    expect(models[0]).toBe('Olala-v1.0-summarise');
  });
});

describe('resumo local cobre o conteúdo inteiro', () => {
  // Transcrição típica de áudio: abertura, desenvolvimento e conclusão
  // com ideias distintas. Resumo que só pega o começo falha aqui.
  const TRANSCRIPT = [
    'Hoje vamos falar sobre o lançamento do aplicativo de entregas da empresa.',
    'O aplicativo de entregas foi pensado para restaurantes pequenos da cidade.',
    'A equipe testou o aplicativo com restaurantes parceiros durante três meses.',
    'Nos testes, os pedidos pelo aplicativo chegaram mais rápido aos clientes.',
    'O maior problema encontrado foi o cadastro dos entregadores no sistema.',
    'Muitos entregadores tiveram dificuldade com a foto do documento no cadastro.',
    'A equipe simplificou o cadastro e reduziu as etapas pela metade.',
    'Depois da mudança, o cadastro dos entregadores ficou bem mais rápido.',
    'Na conclusão, o lançamento nacional ficou marcado para o dia quinze de março.',
    'A empresa espera alcançar duzentos restaurantes no primeiro mês de lançamento.',
    'O suporte aos restaurantes vai funcionar todos os dias durante o lançamento.',
    'Quem tiver dúvidas sobre o lançamento pode falar com a equipe comercial.'
  ].join(' ');

  test('resumo curto inclui o fim, não só a abertura', () => {
    const summary = summarizeLocally(TRANSCRIPT, {
      language: 'pt', style: 'paragraph', length: 'short'
    });
    expect(summary.length).toBeLessThan(TRANSCRIPT.length / 2);
    expect(summary.toLowerCase()).toContain('lançamento');
    expect(summary).toMatch(/março|duzentos|suporte|comercial/);
  });

  test('resumo equilibrado cobre começo, meio e fim', () => {
    const summary = summarizeLocally(TRANSCRIPT, {
      language: 'pt', style: 'paragraph', length: 'medium'
    });
    expect(summary.toLowerCase()).toContain('aplicativo');
    expect(summary.toLowerCase()).toContain('cadastro');
    expect(summary).toMatch(/março|duzentos|suporte|comercial/);
  });

  test('prompt da IA pede síntese do conteúdo inteiro em qualquer tamanho', async () => {
    const prompts: string[] = [];
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      prompts.push(JSON.parse(String(init?.body)).messages[0].content);
      return Response.json({ choices: [{ message: { content: 'Síntese pronta.' } }] });
    }) as unknown as typeof fetch;
    for (const length of ['short', 'medium', 'detailed'] as const) {
      resetTextAiStateForTests();
      await SummarizationService.summarize(TRANSCRIPT, {
        language: 'pt', style: 'paragraph', length
      });
    }
    expect(prompts.length).toBe(3);
    for (const prompt of prompts) {
      expect(prompt).toContain('começo, meio e fim');
      expect(prompt).toContain('próprias palavras');
      expect(prompt).toContain('não copie a abertura');
    }
  });
});
