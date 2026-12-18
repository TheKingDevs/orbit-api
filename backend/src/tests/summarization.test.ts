import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { coversEnding, isWellFormedSummary, SummarizationService, summaryLanguageMatches, trimIncompleteEnding } from '@services/summarization.service';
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
      const prompt = JSON.parse(String(init?.body)).messages[0].content as string;
      prompts.push(prompt);
      // Detalhado de verdade é mais longo que o equilibrado.
      const content = prompt.includes('resumo detalhado')
        ? 'O aplicativo de entregas para restaurantes pequenos foi testado por meses com parceiros, os pedidos chegaram mais rápido aos clientes e o maior problema foi o cadastro dos entregadores. A equipe simplificou o cadastro, reduziu as etapas pela metade e o lançamento nacional ficou para quinze de março, com suporte todos os dias e meta de duzentos restaurantes no primeiro mês.'
        : 'O aplicativo de entregas para restaurantes pequenos foi testado por meses, o cadastro dos entregadores foi simplificado e o lançamento nacional ficou para quinze de março.';
      return Response.json({ choices: [{ message: { content } }] });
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
      // Faixa de palavras (piso e teto), não só teto: é o piso que
      // diferencia o detalhado do equilibrado.
      expect(prompt).toMatch(/no máximo \d+ palavras|entre \d+ e \d+ palavras/);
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
    expect(summary).toMatch(/rebuilt the Abbey/i);
  });

  test('curto e detalhado também comprimem; detalhado traz nome e datas', () => {
    const short = summarizeLocally(SAMPLE, {
      language: 'auto', style: 'paragraph', length: 'short'
    });
    const detailed = summarizeLocally(SAMPLE, {
      language: 'auto', style: 'paragraph', length: 'detailed'
    });
    expect(short.length).toBeLessThan(SAMPLE.length * 0.42);
    expect(short).toMatch(/rebuilt the Abbey/i);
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
    expect(summary).toMatch(/rebuilt the Abbey/i);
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
    expect(summary).toMatch(/rebuilt the Abbey/i);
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


describe('tamanhos e idioma do resumo', () => {
  const AUDIO_LIKE =
    'Hoje eu falei com a equipe sobre as vendas do trimestre e os números vieram melhores do que o esperado porque a divulgação nas redes sociais funcionou bem e o suporte respondeu mais rápido. A gente decidiu contratar mais duas pessoas e revisar as metas no mês que vem com todo mundo presente na reunião de planejamento do próximo trimestre inteiro da empresa.';

  test('detalhado local é maior que o equilibrado, que é maior que o curto', () => {
    const short = summarizeLocally(AUDIO_LIKE, { language: 'pt', style: 'paragraph', length: 'short' });
    const medium = summarizeLocally(AUDIO_LIKE, { language: 'pt', style: 'paragraph', length: 'medium' });
    const detailed = summarizeLocally(AUDIO_LIKE, { language: 'pt', style: 'paragraph', length: 'detailed' });
    expect(medium.length).toBeGreaterThan(short.length);
    expect(detailed.length).toBeGreaterThan(medium.length * 1.1);
    expect(detailed.length).toBeLessThan(AUDIO_LIKE.length);
  });

  test('resumo local não termina no meio da frase', () => {
    const transcript =
      'hoje eu quero falar sobre a reunião de ontem com a equipe de vendas e sobre os resultados do trimestre porque as vendas cresceram bastante nos últimos meses principalmente nas regiões do sul e do sudeste do país e isso aconteceu depois que a gente mudou a estratégia de divulgação nas redes sociais e também depois que o time de suporte passou a responder mais rápido os clientes que chamavam no chat durante o dia inteiro e no fim da reunião a gente decidiu contratar mais duas pessoas para o suporte e marcar uma nova reunião para o mês que vem para revisar as metas do próximo trimestre com todo mundo presente';
    for (const length of ['short', 'medium', 'detailed'] as const) {
      const summary = summarizeLocally(transcript, { language: 'pt', style: 'paragraph', length });
      expect(summary).not.toMatch(/\b(e|que|de|da|do|em|no|na|com|para|sobre|a|o)\.$/i);
      expect(summary.endsWith('.')).toBe(true);
    }
    const detailed = summarizeLocally(transcript, { language: 'pt', style: 'paragraph', length: 'detailed' });
    const medium = summarizeLocally(transcript, { language: 'pt', style: 'paragraph', length: 'medium' });
    expect(detailed.length).toBeGreaterThan(medium.length);
  });

  test('frase final incompleta da IA é cortada ou rejeitada', () => {
    expect(trimIncompleteEnding('O plano reduz o trânsito no centro. Os corredores de ônibus começam em'))
      .toBe('O plano reduz o trânsito no centro.');
    expect(trimIncompleteEnding('O resumo está completo e fechado.')).toBe('O resumo está completo e fechado.');
    expect(trimIncompleteEnding('começo cortado no meio da')).toBeUndefined();
  });

  test('idioma do resumo é conferido na saída', () => {
    expect(summaryLanguageMatches('The city announced a plan to reduce traffic in the center with bus corridors and bike lanes for everyone.', 'en')).toBe(true);
    expect(summaryLanguageMatches('A cidade anunciou um plano para reduzir o trânsito no centro com corredores de ônibus para todos os moradores.', 'en')).toBe(false);
    expect(summaryLanguageMatches('A cidade anunciou um plano para reduzir o trânsito no centro com corredores de ônibus para todos os moradores.', 'pt')).toBe(true);
  });

  test('IA ignorando o idioma pedido recebe correção e responde no idioma', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return Response.json({
        choices: [{
          message: {
            content: calls === 1
              ? 'A cidade quer aliviar o trânsito central com corredores de ônibus, ciclovias e calçadas acessíveis, começando em março e publicando relatórios mensais de acompanhamento para os moradores.'
              : 'The city wants to ease downtown traffic with exclusive bus corridors, bike lanes and accessible sidewalks, starting in March and publishing monthly progress reports for residents.'
          }
        }]
      });
    }) as unknown as typeof fetch;
    const result = await SummarizationService.summarizeDetailed(LONG_TEXT, {
      language: 'en', style: 'paragraph', length: 'medium'
    });
    expect(calls).toBe(2);
    expect(result.language).toBe('en');
    expect(result.summary).toContain('downtown traffic');
  });

  test('sem IA no idioma pedido, o resumo declara o idioma real', async () => {
    globalThis.fetch = (async () =>
      new Response('limite', { status: 429 })) as unknown as typeof fetch;
    const result = await SummarizationService.summarizeDetailed(LONG_TEXT, {
      language: 'en', style: 'paragraph', length: 'medium'
    });
    // Resumo do servidor mantém o idioma do texto e diz isso, em vez
    // de repetir o 'en' pedido como se tivesse traduzido.
    expect(result.language).toBe('pt');
    expect(result.summary.toLowerCase()).toContain('mobilidade');
  });
});

describe('resumo bem formado, sem fragmentos', () => {
  const PT = [
    'A cooperativa de pescadores do litoral norte anunciou nesta semana um programa para recuperar os manguezais da região, que perderam quase metade da área original nas últimas três décadas por causa da ocupação irregular e do despejo de esgoto sem tratamento.',
    'O programa prevê o plantio de mudas de mangue vermelho em quarenta hectares, a remoção de entulho das margens e a instalação de barreiras para conter o lixo que chega com a maré.',
    'Biólogos da universidade estadual vão acompanhar a qualidade da água e contar as espécies de caranguejos e peixes jovens que voltarem a usar o manguezal como berçário.',
    'Os pescadores mais antigos dizem que, quando o mangue estava inteiro, a pesca de camarão rendia o dobro e sustentava as famílias durante todo o ano.',
    'A prefeitura prometeu fiscalizar novas construções na área e multar quem despejar esgoto no rio, mas moradores cobram um cronograma público de fiscalização.',
    'O financiamento inicial vem de um fundo estadual de meio ambiente e cobre dois anos de trabalho, incluindo o pagamento de vinte moradores contratados para o plantio.',
    'Se as mudas vingarem, a cooperativa espera retomar a coleta sustentável de caranguejos em três anos e criar um roteiro de visitas guiadas para escolas da região.',
    'A primeira avaliação dos resultados será publicada em novembro do próximo ano, com dados de sobrevivência das mudas e da qualidade da água.'
  ].join(' ');

  const EN = [
    'The city library system will extend opening hours at twelve branches starting next spring, after a year-long pilot showed that evening visits rose by almost forty percent.',
    'Librarians reported that students used the extra hours to study for exams, while parents attended free computer classes held after dinner.',
    'The expansion will be paid for with a grant from a regional foundation, which also covers new lighting and security staff for the late shifts.',
    'Some residents worried that longer hours would bring noise to quiet streets, but the pilot recorded no increase in complaints.',
    'The library director said the busiest branches will stay open until ten at night on weekdays, and Sunday hours will return for the first time since the budget cuts.',
    'A final decision on permanent funding will be made by the city council in December, based on attendance figures from the first six months.'
  ].join(' ');

  const TRANSCRIPT =
    'então pessoal hoje eu quero contar como foi a mudança do escritório porque a gente saiu daquele prédio antigo no centro e foi para um espaço menor perto da estação e no começo todo mundo achou que ia ficar apertado mas na verdade ficou bem melhor porque as mesas são compartilhadas e a gente conversa mais durante o dia e também o aluguel caiu quase pela metade o que ajudou muito no caixa da empresa e aí a gente conseguiu contratar uma pessoa nova para o atendimento e comprar computadores melhores para todo mundo e o único problema até agora foi o barulho da obra no prédio do lado que começa cedo e atrapalha as ligações com os clientes mas o síndico prometeu que a obra termina no mês que vem e depois disso a ideia é abrir o escritório para receber os clientes pessoalmente duas vezes por semana';

  test('resumo local em português não entrega cláusula solta como frase', () => {
    for (const length of ['short', 'medium', 'detailed'] as const) {
      const summary = summarizeLocally(PT, { language: 'pt', style: 'paragraph', length });
      expect(summary).not.toContain('Se as mudas vingarem.');
      expect(summary).not.toContain('Multar quem despejar');
      expect(summary).not.toContain('Cobre dois anos de trabalho.');
      expect(summary).not.toContain('Com dados de sobrevivência');
      expect(summary).not.toContain('dizem.');
      expect(isWellFormedSummary(summary)).toBe(true);
    }
    const medium = summarizeLocally(PT, { language: 'pt', style: 'paragraph', length: 'medium' });
    const detailed = summarizeLocally(PT, { language: 'pt', style: 'paragraph', length: 'detailed' });
    const short = summarizeLocally(PT, { language: 'pt', style: 'paragraph', length: 'short' });
    expect(medium.length).toBeGreaterThan(short.length);
    expect(detailed.length).toBeGreaterThan(medium.length);
    expect(medium).toContain('manguezais');
    expect(detailed).toContain('novembro');
  });

  test('resumo local em inglês não entrega subordinada solta', () => {
    for (const length of ['short', 'medium', 'detailed'] as const) {
      const summary = summarizeLocally(EN, { language: 'en', style: 'paragraph', length });
      expect(summary).not.toContain('Which also covers');
      expect(summary).not.toContain('While parents attended');
      expect(summary).not.toContain('Based on attendance');
      expect(isWellFormedSummary(summary)).toBe(true);
    }
    const detailed = summarizeLocally(EN, { language: 'en', style: 'paragraph', length: 'detailed' });
    expect(detailed).toContain('library');
    expect(detailed.length).toBeLessThan(EN.length);
  });

  test('transcrição sem pontuação resume em trechos completos, com começo e fim', () => {
    for (const length of ['short', 'medium', 'detailed'] as const) {
      const summary = summarizeLocally(TRANSCRIPT, { language: 'pt', style: 'paragraph', length });
      expect(summary).not.toContain('Centro e foi para');
      expect(summary.endsWith('.')).toBe(true);
      expect(summary.length).toBeLessThan(TRANSCRIPT.length);
    }
    const medium = summarizeLocally(TRANSCRIPT, { language: 'pt', style: 'paragraph', length: 'medium' });
    expect(medium).toContain('mudança do escritório');
    expect(medium).toMatch(/clientes|obra|síndico/);
  });

  test('validação rejeita fragmento, repetição, palavra-chave e cauda pendurada', () => {
    expect(isWellFormedSummary('O programa recupera manguezais do litoral. Plantio de mudas nas margens durante o dia inteiro e no.')).toBe(false);
    expect(isWellFormedSummary('Se as mudas vingarem. A cooperativa espera retomar a coleta em três anos.')).toBe(false);
    expect(isWellFormedSummary('manguezais, mudas, hectares, caranguejos, peixes, berçário, camarão, fiscalização, novembro.')).toBe(false);
    expect(isWellFormedSummary('A cooperativa anunciou o programa de recuperação dos manguezais. A cooperativa anunciou o programa de recuperação dos manguezais.')).toBe(false);
    expect(isWellFormedSummary('que perderam quase metade da área original por causa da ocupação irregular.')).toBe(false);
    expect(isWellFormedSummary('Retomar a coleta sustentável de caranguejos em três anos.')).toBe(false);
    expect(isWellFormedSummary('A cooperativa vai recuperar os manguezais com plantio de mudas. Se as mudas vingarem, a coleta de caranguejos volta em três anos.')).toBe(true);
    expect(isWellFormedSummary('Em novembro, a primeira avaliação dos resultados será publicada para os moradores.')).toBe(true);
  });

  test('reticências no fim são corte, não fechamento', () => {
    expect(trimIncompleteEnding('O plano reduz o trânsito no centro. Os corredores começam em...'))
      .toBe('O plano reduz o trânsito no centro.');
  });

  test('cobertura do fim: resumo só do começo é reprovado', () => {
    expect(coversEnding('A cooperativa anunciou um programa para recuperar os manguezais da região com plantio de mudas.', PT)).toBe(false);
    expect(coversEnding('A cooperativa vai recuperar os manguezais e a primeira avaliação sai em novembro.', PT)).toBe(true);
  });

  test('IA entregando fragmento cai para o resumo do servidor bem formado', async () => {
    globalThis.fetch = (async () =>
      Response.json({
        choices: [{ message: { content: 'O programa recupera manguezais do litoral. Plantio de mudas e remoção de entulho nas margens durante o dia inteiro e no.' } }]
      })) as unknown as typeof fetch;
    const summary = await SummarizationService.summarize(PT, {
      language: 'pt', style: 'paragraph', length: 'medium'
    });
    expect(summary).not.toContain('inteiro e no');
    expect(isWellFormedSummary(summary)).toBe(true);
    expect(summary).toContain('manguezais');
  });
});

describe('frase cortada em inglês não é entregue', () => {
  const EN_NEW = [
    'The coastal town of Marhaven announced on Monday that its aging ferry terminal will be rebuilt over the next eighteen months, with a larger waiting hall and step-free access to every platform.',
    'Ferry operators said the current terminal, built in 1974, can no longer handle the summer crowds that arrive for the island routes.',
    'During the construction, passengers will use a temporary pavilion beside the harbour office, where tickets will be sold from portable counters.',
    'Local shopkeepers worried that the works would block the promenade and drive away visitors during the busiest weekends of the year.',
    'The mayor promised that at least half of the promenade will remain open at all times and that noisy work will stop before the evening sailings.',
    'Engineers will raise the quay by forty centimetres because winter storms have flooded the terminal three times in the past five years.',
    'The new building will include solar panels on the roof, a small cafe run by a local cooperative and lockers for cyclists arriving from the coastal path.',
    'Funding comes from a national transport grant that covers most of the cost, while the town council will pay for the landscaping around the harbour.',
    'Residents will be able to follow the progress of the works through monthly reports published on the town website.',
    'The rebuilt terminal is scheduled to open in June 2028, in time for the sailing festival that brings thousands of visitors to Marhaven every summer.'
  ].join(' ');

  const PT_NEW = [
    'A cidade costeira de Maré Alta anunciou na segunda-feira que o terminal de balsas, já antigo, será reconstruído nos próximos dezoito meses, com um saguão de espera maior e acesso sem degraus a todas as plataformas.',
    'As empresas de balsas afirmaram que o terminal atual, construído em 1974, não consegue mais atender às multidões do verão que chegam para as rotas das ilhas.',
    'Durante a obra, os passageiros usarão um pavilhão temporário ao lado do escritório do porto, onde as passagens serão vendidas em balcões portáteis.',
    'Comerciantes locais temiam que a obra bloqueasse o calçadão e afastasse os visitantes nos fins de semana mais movimentados do ano.',
    'A prefeita prometeu que pelo menos metade do calçadão ficará aberta o tempo todo e que o trabalho barulhento parará antes das travessias da noite.',
    'Os engenheiros elevarão o cais em quarenta centímetros porque as tempestades de inverno alagaram o terminal três vezes nos últimos cinco anos.',
    'O prédio novo terá painéis solares no telhado, um pequeno café administrado por uma cooperativa local e armários para ciclistas que chegam pela ciclovia costeira.',
    'O financiamento vem de um fundo nacional de transporte que cobre a maior parte do custo, enquanto a prefeitura pagará pelo paisagismo ao redor do porto.',
    'Os moradores poderão acompanhar o andamento da obra por relatórios mensais publicados no site da cidade.',
    'O terminal reconstruído deve abrir em junho de 2028, a tempo do festival de vela que traz milhares de visitantes a Maré Alta todos os verões.'
  ].join(' ');

  test('resumo do servidor em inglês: frases completas e cobertura nos três tamanhos', () => {
    const summaries = (['short', 'medium', 'detailed'] as const).map(length =>
      summarizeLocally(EN_NEW, { language: 'en', style: 'paragraph', length })
    );
    for (const summary of summaries) {
      expect(isWellFormedSummary(summary)).toBe(true);
      expect(summary.toLowerCase()).toContain('terminal');
      expect(summary).toContain('June 2028');
      expect(summary).not.toContain('. A small cafe run by');
      expect(summary).not.toMatch(/\b(can|will|than|around|by|for)\.$/);
    }
    expect(summaries[1]).toMatch(/landscaping|harbour|promenade/);
    expect(summaries[2]).toMatch(/cafe|cyclists|residents/i);
    expect(summaries[1].length).toBeGreaterThan(summaries[0].length);
    expect(summaries[2].length).toBeGreaterThan(summaries[1].length);
    const bullets = summarizeLocally(EN_NEW, { language: 'en', style: 'bullets', length: 'detailed' });
    expect(isWellFormedSummary(bullets)).toBe(true);
    expect(bullets.split('\n').every(line => line.startsWith('- '))).toBe(true);
  });

  test('resumo do servidor em português: frases completas e cobertura nos três tamanhos', () => {
    const summaries = (['short', 'medium', 'detailed'] as const).map(length =>
      summarizeLocally(PT_NEW, { language: 'pt', style: 'paragraph', length })
    );
    for (const summary of summaries) {
      expect(isWellFormedSummary(summary)).toBe(true);
      expect(summary.toLowerCase()).toContain('terminal');
      expect(summary).toContain('junho de 2028');
      expect(summary).not.toContain('que o terminal de balsas, já antigo.');
    }
    expect(summaries[1]).toMatch(/financiamento|engenheiros|calçadão/);
    expect(summaries[2]).toMatch(/saguão|moradores|painéis/);
    expect(summaries[1].length).toBeGreaterThan(summaries[0].length);
    expect(summaries[2].length).toBeGreaterThan(summaries[1].length);
    const bullets = summarizeLocally(PT_NEW, { language: 'pt', style: 'bullets', length: 'detailed' });
    expect(isWellFormedSummary(bullets)).toBe(true);
  });

  test('validação rejeita fragmento em inglês e aceita frase completa difícil', () => {
    const fragments = [
      'A larger waiting hall and step-free access to every platform.',
      'A small cafe run by a local cooperative, lockers for cyclists arriving from the coastal path.',
      'Traders who have worked in the hall for decades.',
      'The roof, which has leaked during heavy rain for years.',
      'While the town council will pay for the landscaping around the harbour.',
      'Covering most of the cost, the national transport grant, together with council funding for the landscaping.',
      'The new terminal will be more accessible than.',
      'Passengers will use a temporary pavilion so that they can.',
      'Os médicos afirmaram que o setor atual.',
      'Um fundo que cobre a maior parte do custo.'
    ];
    for (const fragment of fragments) {
      expect(isWellFormedSummary(fragment)).toBe(false);
    }
    const complete = [
      'Based on the attendance figures, the council will decide in December.',
      'When evening visits rose, students studied longer at the library.',
      'Building new homes will help families in the region.',
      'In June the rebuilt terminal will open for the sailing festival.',
      'Traders who have worked in the hall for decades celebrated the decision.',
      'A construção será financiada por um fundo que cobre a maior parte do custo.',
      'Na verdade ficou bem melhor porque as mesas são compartilhadas.'
    ];
    for (const sentence of complete) {
      expect(isWellFormedSummary(sentence)).toBe(true);
    }
  });

  test('corte sem pontuação não ganha ponto fabricado; fragmento final sai', () => {
    expect(trimIncompleteEnding(
      'The town will rebuild its ferry terminal over eighteen months so that passengers can'
    )).toBeUndefined();
    expect(trimIncompleteEnding(
      'Tickets will be sold from portable'
    )).toBeUndefined();
    expect(trimIncompleteEnding(
      'The town will rebuild its ferry terminal over the next eighteen months. A larger waiting hall and step-free access to every platform.'
    )).toBe('The town will rebuild its ferry terminal over the next eighteen months.');
  });

  test('IA cortando o curto e o detalhado em inglês cai para o resumo do servidor completo', async () => {
    const cut: Record<string, string> = {
      short: 'A larger waiting hall and step-free access to every platform, with solar panels and a cafe run by',
      detailed: 'The town will rebuild its ferry terminal over the next eighteen months so that passengers can'
    };
    for (const length of ['short', 'detailed'] as const) {
      resetTextAiStateForTests();
      globalThis.fetch = (async () =>
        Response.json({
          choices: [{ message: { content: cut[length] } }]
        })) as unknown as typeof fetch;
      const result = await SummarizationService.summarizeDetailed(EN_NEW, {
        language: 'en', style: 'paragraph', length
      });
      expect(result.language).toBe('en');
      expect(isWellFormedSummary(result.summary)).toBe(true);
      expect(result.summary.toLowerCase()).toContain('terminal');
      expect(result.summary).toContain('June 2028');
      expect(result.summary).not.toContain('passengers can');
      expect(result.summary).not.toMatch(/cafe run by\.?$/);
    }
  });
});
