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
      return Response.json({ choices: [{ message: { content: 'A cidade quer aliviar o trânsito central com corredores de ônibus, ciclovias e calçadas acessíveis, começando em março e publicando relatórios mensais de acompanhamento.' } }] });
    }) as unknown as typeof fetch;

    const summary = await SummarizationService.summarize(LONG_TEXT, {
      language: 'pt', style: 'paragraph', length: 'medium'
    });
    expect(summary).toContain('aliviar o trânsito central');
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
      return Response.json({ choices: [{ message: { content: 'O aplicativo de entregas para restaurantes pequenos foi testado por meses, o cadastro dos entregadores foi simplificado e o lançamento nacional ficou para quinze de março.' } }] });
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
      expect(prompt).toContain('no máximo');
      expect(prompt).toContain('palavras');
    }
  });
});

describe('transcrição curta resume de verdade', () => {
  // Transcrição real da fala de exemplo do playground (25s): 406
  // caracteres, 5 frases. Antes, o resumo equilibrado devolvia 248
  // caracteres de frases literais (61% da fonte) e o detalhado 74%.
  const SAMPLE =
    "Well, I'm John Hall, and I'm the Dean of Westminster. " +
    "And I'm standing behind the high-altor of Westminster Abbey. " +
    'In the shrine of St. Edward the confessor, which for me is the very heart of the Abbey. ' +
    'Edward was the last Anglo-Saxon King of England, renowned for his Christian faith. ' +
    'He rained from 1042 to 1066 and rebuilt the Abbey with its abbey church and Peter, beside his new palace of Westminster.';

  test('equilibrado comprime e cobre começo, meio e fim sem prefixo literal', () => {
    const summary = summarizeLocally(SAMPLE, {
      language: 'auto', style: 'paragraph', length: 'medium'
    });
    expect(summary.length).toBeLessThan(SAMPLE.length * 0.58);
    expect(SAMPLE.startsWith(summary)).toBe(false);
    expect(summary).not.toContain('Well');
    expect(summary).toContain('Westminster Abbey');
    expect(summary).toMatch(/heart of the Abbey|Anglo-Saxon/);
    expect(summary).toContain('Rebuilt the Abbey');
  });

  test('curto e detalhado também comprimem; detalhado traz nome e datas', () => {
    const short = summarizeLocally(SAMPLE, {
      language: 'auto', style: 'paragraph', length: 'short'
    });
    const detailed = summarizeLocally(SAMPLE, {
      language: 'auto', style: 'paragraph', length: 'detailed'
    });
    expect(short.length).toBeLessThan(SAMPLE.length * 0.42);
    expect(short).toContain('Rebuilt the Abbey');
    expect(detailed.length).toBeLessThan(SAMPLE.length * 0.72);
    expect(detailed.length).toBeGreaterThan(short.length);
    expect(detailed).toContain('John Hall');
    expect(detailed).toContain('1042');
  });

  test('tópicos da fala de exemplo são tópicos de verdade e menores que a fonte', () => {
    const summary = summarizeLocally(SAMPLE, {
      language: 'auto', style: 'bullets', length: 'medium'
    });
    const lines = summary.split('\n');
    expect(lines.length).toBeGreaterThanOrEqual(2);
    expect(lines.every(line => line.startsWith('- '))).toBe(true);
    expect(summary.length).toBeLessThan(SAMPLE.length * 0.65);
    expect(summary).toContain('Rebuilt the Abbey');
  });

  test('poucas frases nunca voltam inteiras, em nenhum tamanho', () => {
    const cases = [
      'A equipe apresentou o novo aplicativo de entregas para restaurantes pequenos. Os testes mostraram pedidos mais rápidos, mas o cadastro dos entregadores foi o maior problema. Na conclusão, o lançamento nacional ficou marcado para quinze de março.',
      'A equipe apresentou o novo aplicativo de entregas para restaurantes pequenos da cidade. Na conclusão, o lançamento nacional ficou marcado para quinze de março.',
      'A equipe apresentou o novo aplicativo de entregas para restaurantes pequenos, testou o cadastro dos entregadores durante três meses e marcou o lançamento nacional para quinze de março.',
      'hoje falamos do lançamento do aplicativo depois testamos o cadastro dos entregadores e no fim marcamos a data nacional para março'
    ];
    for (const text of cases) {
      for (const length of ['short', 'medium', 'detailed'] as const) {
        const summary = summarizeLocally(text, { language: 'pt', style: 'paragraph', length });
        expect(summary).not.toBe(text);
        expect(summary.length).toBeLessThan(text.length);
        expect(summary.toLowerCase()).toContain('março');
        expect(summary.toLowerCase()).toContain('aplicativo');
      }
    }
  });

  test('IA devolvendo o começo literal é rejeitada e cai para o resumo do servidor', async () => {
    globalThis.fetch = (async () =>
      Response.json({
        choices: [{ message: { content: SAMPLE.slice(0, 240) } }]
      })) as unknown as typeof fetch;
    const summary = await SummarizationService.summarize(
      SAMPLE,
      { language: 'auto', style: 'paragraph', length: 'medium' },
      'en'
    );
    expect(SAMPLE.startsWith(summary)).toBe(false);
    expect(summary.length).toBeLessThan(SAMPLE.length * 0.58);
    expect(summary).toContain('Rebuilt the Abbey');
  });

  test('IA devolvendo texto longo demais também cai para o resumo do servidor', async () => {
    const longParaphrase = Array.from({ length: 6 }, () =>
      'A fala apresenta o local, descreve a sua importância histórica e menciona o rei ligado à reconstrução do templo e do palácio vizinho.'
    ).join(' ');
    globalThis.fetch = (async () =>
      Response.json({
        choices: [{ message: { content: longParaphrase } }]
      })) as unknown as typeof fetch;
    const summary = await SummarizationService.summarize(
      SAMPLE,
      { language: 'auto', style: 'paragraph', length: 'medium' },
      'en'
    );
    expect(summary).not.toContain('importância histórica');
    expect(summary.length).toBeLessThan(SAMPLE.length * 0.58);
  });

  test('síntese boa da IA é mantida, inclusive em tópicos', async () => {
    globalThis.fetch = (async () =>
      Response.json({
        choices: [{
          message: {
            content:
              'John Hall, dean of Westminster, speaks from the shrine of St Edward, the heart of the Abbey. Edward, the last Anglo-Saxon king, rebuilt the Abbey beside his palace.'
          }
        }]
      })) as unknown as typeof fetch;
    const summary = await SummarizationService.summarize(
      SAMPLE,
      { language: 'auto', style: 'bullets', length: 'medium' },
      'en'
    );
    expect(summary).toContain('John Hall');
    expect(summary.split('\n').every(line => line.startsWith('- '))).toBe(true);
  });
});
