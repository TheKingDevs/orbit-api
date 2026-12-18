import type { SummarizeOptions } from '@apptypes/ai.type';

// Resumo extrativo executado no próprio servidor: seleciona as frases mais
// representativas do conteúdo (relevância dos termos, posição e cobertura,
// com penalidade para frases redundantes). Não chama nenhum serviço externo,
// não depende de chave nem de cota e não tem custo por requisição — o único
// limite é o tamanho de entrada já validado pela rota. O texto resumido
// mantém o idioma do conteúdo de origem.
const STOPWORDS = new Set([
  // português
  'a', 'o', 'e', 'de', 'da', 'do', 'das', 'dos', 'em', 'no', 'na', 'nos', 'nas',
  'um', 'uma', 'uns', 'umas', 'para', 'por', 'pelo', 'pela', 'pelos', 'pelas',
  'com', 'sem', 'que', 'se', 'ao', 'aos', 'à', 'às', 'é', 'são', 'foi', 'foram',
  'ser', 'está', 'estão', 'como', 'mais', 'mas', 'ou', 'já', 'também', 'muito',
  'quando', 'onde', 'isso', 'esse', 'essa', 'este', 'esta', 'ele', 'ela', 'eles',
  'elas', 'seu', 'sua', 'seus', 'suas', 'lhe', 'me', 'te', 'nos', 'vos', 'eu',
  'você', 'vocês', 'nós', 'há', 'sobre', 'entre', 'até', 'após', 'antes',
  'durante', 'apenas', 'ainda', 'assim', 'então', 'porque', 'pois', 'logo',
  'nem', 'não', 'sim', 'só', 'mesmo', 'mesma', 'outro', 'outra', 'outros',
  'outras', 'todo', 'toda', 'todos', 'todas', 'cada', 'qual', 'quais', 'quem',
  'era', 'eram', 'tem', 'têm', 'ter', 'sendo', 'seja', 'sejam', 'pode', 'podem',
  // inglês
  'the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'on', 'at', 'for', 'with',
  'without', 'by', 'from', 'as', 'is', 'are', 'was', 'were', 'be', 'been',
  'being', 'it', 'its', 'this', 'that', 'these', 'those', 'he', 'she', 'they',
  'we', 'you', 'i', 'his', 'her', 'their', 'our', 'your', 'my', 'not', 'no',
  'but', 'if', 'then', 'than', 'so', 'such', 'into', 'over', 'under', 'about',
  'after', 'before', 'during', 'also', 'more', 'most', 'other', 'some', 'any',
  'each', 'when', 'where', 'which', 'who', 'what', 'how', 'all', 'can', 'could',
  'will', 'would', 'should', 'may', 'might', 'have', 'has', 'had', 'do', 'does'
]);

const ABBREVIATIONS = /\b(dr|dra|sr|sra|srta|prof|profa|etc|ex|p\.ex|obs|art|cap|pág|pag|vol|ed|fig|nº|no)\.$/i;

function normalizeWord(word: string): string {
  const base = word
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase();
  // Redução leve de sufixos frequentes em português para agrupar variantes.
  return base
    .replace(/(mente|ções|ção|ões|ão|idades|idade|adores|adora|ador|ando|endo|indo|ados|adas|ado|ada|idos|idas|ido|ida)$/, '')
    .replace(/(es|s)$/, '');
}

function tokenize(sentence: string): string[] {
  const words = sentence.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return words
    .map(normalizeWord)
    .filter(word => word.length > 2 && !STOPWORDS.has(word));
}

const PT_MARKERS = new Set(['de', 'que', 'não', 'para', 'com', 'uma', 'os', 'das', 'dos', 'em', 'por', 'mais', 'como', 'foi', 'são', 'ao', 'ele', 'ela', 'seu', 'sua', 'também', 'já', 'muito', 'sobre', 'entre', 'depois', 'antes', 'porque', 'quando', 'onde']);
const EN_MARKERS = new Set(['the', 'and', 'of', 'to', 'in', 'is', 'are', 'was', 'were', 'for', 'with', 'that', 'this', 'from', 'have', 'has', 'not', 'but', 'they', 'their', 'which', 'when', 'where', 'because', 'about', 'after', 'before', 'more', 'also', 'into']);

/**
 * Idioma provável do texto (pt/en) pelas palavras mais comuns.
 * Sem sinal claro devolve 'auto': melhor não afirmar idioma do que
 * declarar um que o resumo não tem.
 */
export function detectSummaryLanguage(text: string): 'pt' | 'en' | 'auto' {
  const words = text.toLowerCase().match(/[\p{L}]+/gu) ?? [];
  let pt = 0;
  let en = 0;
  for (const word of words) {
    if (PT_MARKERS.has(word)) pt += 1;
    if (EN_MARKERS.has(word)) en += 1;
  }
  if (pt === 0 && en === 0) return 'auto';
  if (pt >= en * 1.5) return 'pt';
  if (en >= pt * 1.5) return 'en';
  return pt > en ? 'pt' : en > pt ? 'en' : 'auto';
}

export function splitSentences(text: string): string[] {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return [];

  const parts: string[] = [];
  let start = 0;
  for (let i = 0; i < clean.length; i += 1) {
    const char = clean[i];
    if (char !== '.' && char !== '!' && char !== '?' && char !== '…') continue;
    const next = clean[i + 1];
    if (next !== undefined && next !== ' ' && next !== '"' && next !== ')') continue;
    const candidate = clean.slice(start, i + 1).trim();
    // Não corta em abreviatura nem em número decimal/abreviado.
    if (char === '.' && ABBREVIATIONS.test(candidate)) continue;
    if (candidate.length >= 12) {
      parts.push(candidate);
      start = i + 1;
    }
  }
  const rest = clean.slice(start).trim();
  if (rest.length >= 12) parts.push(rest);
  else if (rest && parts.length > 0) parts[parts.length - 1] = `${parts[parts.length - 1]} ${rest}`.trim();
  else if (rest) parts.push(rest);

  // Transcrições de áudio podem vir sem pontuação: divide em trechos por
  // palavras para ainda assim selecionar as partes mais representativas.
  if (parts.length <= 1 && clean.length > 300) {
    const words = clean.split(' ');
    const chunks: string[] = [];
    for (let i = 0; i < words.length; i += 20) {
      chunks.push(words.slice(i, i + 20).join(' '));
    }
    return chunks;
  }
  return parts;
}

interface ScoredSentence {
  index: number;
  text: string;
  tokens: string[];
  score: number;
}

function scoreSentences(sentences: string[]): ScoredSentence[] {
  const tokenLists = sentences.map(tokenize);
  const documentFrequency = new Map<string, number>();
  for (const tokens of tokenLists) {
    for (const token of new Set(tokens)) {
      documentFrequency.set(token, (documentFrequency.get(token) ?? 0) + 1);
    }
  }
  const total = sentences.length;

  const vectors = tokenLists.map(tokens => {
    const vector = new Map<string, number>();
    for (const token of tokens) {
      const idf = Math.log(1 + total / (documentFrequency.get(token) ?? 1));
      vector.set(token, (vector.get(token) ?? 0) + idf);
    }
    return vector;
  });
  const norms = vectors.map(vector =>
    Math.sqrt([...vector.values()].reduce((sum, value) => sum + value * value, 0)) || 1
  );

  // Relevância por centralidade: frase importante é a que se parece com as
  // demais frases do conteúdo (ideia central repetida ao longo do texto).
  const centrality = vectors.map((vector, i) => {
    let sum = 0;
    for (let j = 0; j < total; j += 1) {
      if (j === i) continue;
      let dot = 0;
      for (const [token, value] of vector) {
        const other = vectors[j].get(token);
        if (other) dot += value * other;
      }
      sum += dot / (norms[i] * norms[j]);
    }
    return total > 1 ? sum / (total - 1) : 0;
  });

  return sentences.map((text, index) => {
    // Abertura pesa só um pouco: a cobertura do texto inteiro vem da
    // seleção por segmentos, não de privilegiar o começo.
    const positionBias = 1 - index / Math.max(total, 1);
    const hasNumber = /\d/.test(text) ? 0.05 : 0;
    const lengthPenalty = text.length > 320 ? 0.85 : text.length < 40 ? 0.8 : 1;
    return {
      index,
      text,
      tokens: tokenLists[index],
      score: (centrality[index] * 2 + positionBias * 0.04 + hasNumber) * lengthPenalty
    };
  });
}

function targetCount(total: number, options: SummarizeOptions): number {
  if (options.length === 'short') return Math.min(total, 2);
  if (options.length === 'detailed') return Math.min(total, Math.max(4, Math.ceil(total * 0.4)));
  return Math.min(total, Math.max(3, Math.ceil(total * 0.25)));
}

const MAX_SUMMARY_CHARS: Record<SummarizeOptions['length'], number> = {
  short: 500,
  medium: 1_000,
  detailed: 1_900
};

/** Resume o texto no próprio servidor, sem serviço externo nem cota. */
export function summarizeLocally(text: string, options: SummarizeOptions): string {
  const sentences = splitSentences(text);
  if (sentences.length === 0) return text.trim();

  const wanted = targetCount(sentences.length, options);
  if (wanted >= sentences.length) {
    return format(sentences, options);
  }

  const scored = scoreSentences(sentences);
  const selected: ScoredSentence[] = [];
  const covered = new Set<string>();

  // Cobertura do texto inteiro: o conteúdo é dividido em tantos
  // segmentos contíguos quantas frases o resumo terá (começo, meio e
  // fim incluídos) e cada segmento entrega sua frase mais
  // representativa, com penalidade para termos já cobertos pelos
  // segmentos anteriores. Sem isso, o resumo virava só a abertura —
  // o defeito visto no resumo de áudio, cuja transcrição concentra
  // as ideias centrais ao longo de toda a fala.
  for (let segment = 0; segment < wanted; segment += 1) {
    // O último segmento é sempre o terço final: mesmo no resumo curto
    // (2 frases), a conclusão entra — começo e fim, não começo e meio.
    const from = segment === wanted - 1
      ? Math.max(Math.floor((segment * scored.length) / wanted), Math.floor((2 * scored.length) / 3))
      : Math.floor((segment * scored.length) / wanted);
    const to = Math.max(from + 1, Math.floor(((segment + 1) * scored.length) / wanted));
    let best: ScoredSentence | undefined;
    let bestValue = -Infinity;
    for (const candidate of scored.slice(from, to)) {
      if (selected.includes(candidate)) continue;
      const fresh = candidate.tokens.filter(token => !covered.has(token)).length;
      const novelty = candidate.tokens.length ? fresh / candidate.tokens.length : 0;
      const value = candidate.score * (0.45 + 0.55 * novelty);
      if (value > bestValue) {
        bestValue = value;
        best = candidate;
      }
    }
    if (!best) break;
    selected.push(best);
    for (const token of best.tokens) covered.add(token);
  }

  selected.sort((a, b) => a.index - b.index);
  // Tamanho respeitado sem perder o fim: se estourar o teto, saem as
  // frases de menor relevância do meio; a primeira e a última ficam.
  const limit = MAX_SUMMARY_CHARS[options.length];
  const kept = [...selected];
  const totalChars = () => kept.reduce((sum, sentence) => sum + sentence.text.length + 1, 0);
  while (kept.length > 2 && totalChars() > limit) {
    let worstAt = 1;
    for (let i = 1; i < kept.length - 1; i += 1) {
      if (kept[i].score < kept[worstAt].score) worstAt = i;
    }
    kept.splice(worstAt, 1);
  }
  return format(kept.map(sentence => sentence.text), options);
}

function format(sentences: string[], options: SummarizeOptions): string {
  const clean = sentences.map(sentence => sentence.trim()).filter(Boolean);
  if (options.style === 'bullets') {
    return clean.map(sentence => `- ${sentence}`).join('\n');
  }
  return clean.join(' ');
}
