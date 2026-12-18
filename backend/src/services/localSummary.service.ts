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

const ABBREVIATIONS = /\b(dr|dra|sr|sra|srta|prof|profa|etc|ex|p\.ex|obs|art|cap|pág|pag|vol|ed|fig|nº|no|st|sta|sto|mr|mrs|ms|jr|gen|sen|gov|univ|dept|approx|vs)\.$/i;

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

  // Transcrições de áudio podem vir sem pontuação: divide em trechos
  // para ainda assim selecionar as partes mais representativas. O
  // corte procura uma conjunção perto do tamanho alvo em vez de
  // parar no meio da ideia ("...durante o dia inteiro e no").
  if (parts.length <= 1 && clean.length > 300) {
    const words = clean.split(' ');
    const chunks: string[] = [];
    let start = 0;
    while (start < words.length) {
      let end = Math.min(start + 20, words.length);
      if (end < words.length) {
        for (let i = end; i > start + 12; i -= 1) {
          if (/^(e|mas|porque|depois|então|quando|and|but|because|then)$/i.test(words[i])) {
            end = i;
            break;
          }
        }
      }
      chunks.push(words.slice(start, end).join(' '));
      start = end;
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

function targetCount(total: number, options: SummarizeOptions, sentenceCount = total): number {
  // Sem piso que engula a fonte: numa transcrição curta, pedir 3 ou 4
  // frases de um total de 5 ou 6 devolvia quase o texto inteiro,
  // palavra por palavra. A quantidade cresce com o conteúdo e o teto
  // relativo abaixo garante a compressão mesmo quando todas as
  // unidades entram (fonte de 2 ou 3 frases).
  if (options.length === 'short') return Math.min(total, 2);
  // Teto pelo número de frases: unidade aqui pode ser cláusula, e
  // pedir 35% das cláusulas de um texto de 8 frases devolvia 8
  // fragmentos soltos em vez de 4 ou 5 frases completas.
  const mediumCap = Math.max(3, Math.ceil(sentenceCount * 0.65));
  const medium = Math.min(total, mediumCap, Math.max(3, Math.ceil(total * 0.35)));
  if (options.length === 'medium') return medium;
  // Detalhado precisa diferir do equilibrado de verdade: com poucos
  // trechos, os dois pediam a mesma quantidade e devolviam o mesmo
  // resumo. Havendo trecho sobrando, o detalhado leva ao menos um a
  // mais (o teto relativo abaixo ainda garante a compressão).
  const detailedCap = Math.max(medium + 1, Math.ceil(sentenceCount * 0.95));
  return Math.min(
    total,
    detailedCap,
    Math.max(medium + (total >= 5 ? 1 : 0), Math.ceil(total * 0.55))
  );
}

const MAX_SUMMARY_CHARS: Record<SummarizeOptions['length'], number> = {
  short: 500,
  medium: 1_000,
  detailed: 1_900
};

// Teto relativo ao tamanho da fonte: resumo equilibrado de uma fala de
// 400 caracteres não pode ter 250 (61% da fonte, frases literais). Em
// fonte bem curta a compressão extrativa tem limite físico, então o
// teto é um pouco maior — mas continua menor que a fonte, sempre.
const MAX_SUMMARY_RATIO: Record<SummarizeOptions['length'], number> = {
  short: 0.42,
  medium: 0.58,
  detailed: 0.72
};
const MAX_SUMMARY_RATIO_SHORT_SOURCE: Record<SummarizeOptions['length'], number> = {
  short: 0.55,
  medium: 0.68,
  detailed: 0.8
};

interface SummaryUnit {
  text: string;
  /** Frase de origem: cláusulas vizinhas da mesma frase se juntam. */
  sentence: number;
  /** Cláusula que sozinha não é frase completa (subordinada, infinitivo...). */
  fragment: boolean;
  /** Fragmento verbal com conteúdo (predicado sem sujeito): juntável. */
  verbFragment?: boolean;
}

// Inícios que denunciam cláusula dependente: selecionada sozinha, ela
// vira fragmento com ponto final ("Se as mudas vingarem.", "Com dados
// de sobrevivência...", "Which also covers new lighting.").
const FRAGMENT_STARTERS = new Set([
  'se', 'quando', 'enquanto', 'porque', 'como', 'embora', 'caso', 'conforme',
  'que', 'which', 'who', 'whom', 'onde', 'where', 'when', 'while', 'if',
  'because', 'although', 'since', 'unless', 'until',
  'com', 'para', 'por', 'pelo', 'pela', 'de', 'do', 'da', 'dos', 'das',
  'em', 'no', 'na', 'nos', 'nas', 'ao', 'aos', 'à', 'às', 'sobre', 'entre',
  'após', 'antes', 'durante', 'até', 'sem', 'based', 'with', 'for', 'from',
  'in', 'on', 'at', 'by', 'about', 'after', 'before', 'during', 'into',
  'over', 'under', 'between', 'beside', 'to'
]);

/**
 * A cláusula, sozinha, lê como frase completa? Subordinada, relativa,
 * sintagma preposicional, infinitivo/gerúndio inicial e verbo sem
 * sujeito vindo do meio da frase são fragmentos: podem entrar se o
 * segmento não tiver nada melhor, mas perdem para qualquer cláusula
 * completa do mesmo trecho.
 */
function fragmentKind(text: string, clauseIndex: number): 'subordinate' | 'verb' | undefined {
  const clean = text.trim();
  // "which for me is the very heart..." vira sintagma nominal legível
  // na formatação; não é fragmento.
  if (/^(which|que)\s+(for me|para mim)\s+(is|é)\s+/i.test(clean)) return undefined;
  const words = clean.split(/\s+/);
  const first = (words[0] ?? '').toLowerCase().replace(/[^\p{L}]/gu, '');
  // Terminar em palavra pendurada é corte no meio da ideia
  // ("Os pescadores mais antigos dizem que").
  const last = (words[words.length - 1] ?? '').toLowerCase().replace(/[^\p{L}]/gu, '');
  if (['que', 'e', 'mas', 'de', 'com', 'para', 'por', 'em', 'a', 'o', 'and', 'but', 'the', 'of', 'to', 'with', 'for'].includes(last)) {
    return 'subordinate';
  }
  if (!first) return 'subordinate';
  if (FRAGMENT_STARTERS.has(first)) {
    // Abertura circunstancial com a oração principal depois da
    // vírgula é frase completa ("Em março, a prefeitura...").
    return clean.includes(',') ? undefined : 'subordinate';
  }
  // Infinitivo ou gerúndio abrindo a cláusula: falta o sujeito
  // ("Multar quem despejar...", "Comprar computadores melhores...").
  if (/^[\p{L}]{3,}(ar|er|ir)$/u.test(first) && clauseIndex >= 0 && words.length > 2) {
    // Substantivo terminado igual existe ("lugar", "prazer"): só
    // conta como infinitivo se o que segue não for artigo/adjetivo
    // de sintagma nominal simples.
    const second = (words[1] ?? '').toLowerCase();
    if (!['de', 'do', 'da', 'em', 'no', 'na'].includes(second)) return 'subordinate';
  }
  if (/(ando|endo|indo|ing)$/.test(first) && first.length > 5) return 'subordinate';
  // Verbo sem sujeito vindo do meio da frase ("sustentava as
  // famílias", "cobre dois anos", "rebuilt the Abbey"): cláusula não
  // inicial começando minúscula sem artigo/pronome de sujeito.
  if (clauseIndex > 0 && /^[a-zà-ÿ]/.test(clean)) {
    const subjectStarters = new Set([
      'o', 'a', 'os', 'as', 'um', 'uma', 'uns', 'umas', 'ele', 'ela',
      'eles', 'elas', 'isso', 'esse', 'essa', 'este', 'esta', 'the',
      'he', 'she', 'they', 'it', 'this', 'that', 'mas', 'but', 'e', 'and'
    ]);
    if (!subjectStarters.has(first)) return 'verb';
  }
  return undefined;
}

/**
 * Divide uma frase nas cláusulas que a compõem (vírgulas, ponto e
 * vírgula, conjunções com os dois lados substanciais). É o que permite
 * resumir transcrição curta de verdade: selecionar cláusulas de todo o
 * texto em vez de frases inteiras, que juntas são quase a fonte.
 * Frase longa sem pontuação vira trechos por palavras.
 */
function splitClauses(sentence: string): string[] {
  const body = sentence.replace(/[.!?…]+$/, '').trim();
  if (!body) return [];
  let parts = body.split(/\s*[,;:]\s+|\s+[—–]\s+/).map(part => part.trim()).filter(Boolean);

  // Conjunção ligando duas ideias completas também separa cláusula;
  // lado curto ("igreja e Pedro") não separa.
  parts = parts.flatMap(part => {
    const match = /^(.{22,}?)\s+(?:and|but|e|mas)\s+(.{22,})$/i.exec(part);
    return match ? [match[1].trim(), match[2].trim()] : [part];
  });

  // Cláusula curta demais ("Well", "Na conclusão") anda junto da
  // vizinha em vez de virar unidade sozinha.
  const merged: string[] = [];
  for (const part of parts) {
    const previous = merged[merged.length - 1];
    if (previous !== undefined && (previous.length < 20 || part.length < 14)) {
      merged[merged.length - 1] = `${previous}, ${part}`;
    } else {
      merged.push(part);
    }
  }

  if (merged.length === 1) {
    const words = merged[0].split(/\s+/);
    if (words.length > 14) {
      const chunks: string[] = [];
      for (let i = 0; i < words.length; i += 9) {
        chunks.push(words.slice(i, i + 9).join(' '));
      }
      return chunks;
    }
  }
  return merged;
}

function buildUnits(sentences: string[]): SummaryUnit[] {
  const units: SummaryUnit[] = [];
  sentences.forEach((sentence, index) => {
    // Conteúdo longo resume por frases; conteúdo curto (ou frase muito
    // longa) resume por cláusulas, senão não há o que comprimir.
    if (sentences.length <= 8 || sentence.length > 140) {
      splitClauses(sentence).forEach((clause, clauseIndex) => {
        const kind = fragmentKind(clause, clauseIndex);
        units.push({
          text: clause,
          sentence: index,
          fragment: kind !== undefined,
          verbFragment: kind === 'verb'
        });
      });
    } else {
      const text = sentence.replace(/[.!?…]+$/, '').trim();
      const kind = fragmentKind(text, 0);
      units.push({
        text,
        sentence: index,
        fragment: kind !== undefined,
        verbFragment: kind === 'verb'
      });
    }
  });
  return units.filter(unit => unit.text.length > 0);
}

const LEADING_FILLER = /^(well|so|now|and|but|bom|então|entao|aí|ai|olha|e|mas)[,\s]+/i;

function cleanUnitStart(text: string): string {
  // Cláusula relativa solta vira sintagma nominal legível:
  // "which for me is the very heart..." -> "The very heart...".
  const nominal = text.replace(/^(which|que)\s+(for me|para mim)\s+(is|é)\s+/i, '');
  const stripped = nominal.replace(LEADING_FILLER, '').trim();
  const base = stripped.length >= 12 ? stripped : text.trim();
  return base.charAt(0).toUpperCase() + base.slice(1);
}

// Palavras que nunca fecham uma frase: unidade terminando nelas foi
// cortada no meio da ideia e precisa perder a cauda pendurada.
const DANGLING_END = new Set([
  'e', 'mas', 'que', 'de', 'da', 'do', 'das', 'dos', 'em', 'no', 'na', 'nos', 'nas',
  'com', 'para', 'por', 'pelo', 'pela', 'ao', 'aos', 'à', 'às', 'o', 'a', 'os', 'as',
  'um', 'uma', 'uns', 'umas', 'seu', 'sua', 'seus', 'suas', 'este', 'esta', 'esse', 'essa',
  'sobre', 'entre', 'após', 'antes', 'durante', 'até', 'sem', 'também',
  'and', 'but', 'the', 'of', 'to', 'in', 'on', 'at', 'for', 'with', 'a', 'an', 'its', 'their',
  'about', 'after', 'before', 'during', 'into', 'over', 'under', 'between'
]);

/** Remove cauda pendurada ("...falou sobre", "...inteiro e no"). */
export function cleanDanglingEnding(text: string): string {
  const words = text.replace(/[,;:]+$/, '').trim().split(/\s+/).filter(Boolean);
  while (words.length > 3) {
    const last = words[words.length - 1].toLowerCase().replace(/[.!?…]+$/, '');
    if (!DANGLING_END.has(last)) break;
    words.pop();
  }
  return words.join(' ');
}

function formatUnits(units: SummaryUnit[], options: SummarizeOptions): string {
  const groups: string[] = [];
  let current: string[] = [];
  let currentSentence = -1;
  const flush = () => {
    if (current.length === 0) return;
    const joined = cleanDanglingEnding(
      current
        .map((part, index) => cleanDanglingEnding(index === 0 ? cleanUnitStart(part) : part.trim()))
        .join(', ')
        .replace(/[.!?…]+$/, '')
    );
    if (joined) groups.push(`${joined}.`);
    current = [];
  };
  for (const unit of units) {
    if (unit.sentence !== currentSentence) {
      flush();
      currentSentence = unit.sentence;
    }
    current.push(unit.text);
  }
  flush();
  if (options.style === 'bullets') {
    return groups.map(group => `- ${group}`).join('\n');
  }
  return groups.join(' ');
}

/**
 * Encurta uma unidade sem inventar texto: sai a última cláusula, ou a
 * abertura circunstancial ("Na conclusão, ..."), ou as últimas
 * palavras. Devolve undefined quando não dá para encurtar mais.
 */
const DATE_OR_NUMBER = /\d|janeiro|fevereiro|março|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro|january|february|march|april|may|june|july|august|september|october|november|december/i;

function shortenUnit(text: string, allowWordTrim: boolean, protectTail = false): string | undefined {
  const clauses = text.split(/\s*[,;:]\s+/).map(part => part.trim()).filter(Boolean);
  if (clauses.length > 1) {
    const head = clauses.slice(0, -1).join(', ');
    const tail = clauses.slice(1).join(', ');
    // Conclusão com data/número na última cláusula não é o que sai
    // para caber no teto: sai o começo e fica a conclusão.
    const lastClause = clauses[clauses.length - 1];
    if (
      DATE_OR_NUMBER.test(lastClause) &&
      !DATE_OR_NUMBER.test(head) &&
      lastClause.length >= 25
    ) {
      return cleanDanglingEnding(lastClause);
    }
    // Abertura circunstancial curta sai antes do conteúdo principal.
    if (clauses[0].length < 25 && tail.length >= 25) return tail;
    if (head.length >= 25) return cleanDanglingEnding(head);
    if (tail.length >= 25) return cleanDanglingEnding(tail);
  }
  // Corte na última frase preposicional: termina a ideia em vez de
  // parar no meio dela ("...de entregas para" nunca sai).
  const preposition = /^(.*\S)\s+(?:para|de|do|da|dos|das|com|em|por|for|with|beside|junto a)\s+\S.*$/i.exec(text);
  if (preposition && preposition[1].length >= 30 && text.length - preposition[1].length >= 12) {
    // A cauda da conclusão com data/número não sai para caber no teto.
    if (protectTail && DATE_OR_NUMBER.test(text.slice(preposition[1].length))) return undefined;
    return cleanDanglingEnding(preposition[1]);
  }
  if (!allowWordTrim) return undefined;
  if (protectTail && DATE_OR_NUMBER.test(text.split(/\s+/).slice(-3).join(' '))) return undefined;
  const words = text.split(/\s+/);
  if (words.length > 6) return cleanDanglingEnding(words.slice(0, -2).join(' '));
  return undefined;
}

const PREVIOUS_LENGTH: Record<SummarizeOptions['length'], SummarizeOptions['length'] | undefined> = {
  short: undefined,
  medium: 'short',
  detailed: 'medium'
};

/** Resume o texto no próprio servidor, sem serviço externo nem cota. */
export function summarizeLocally(text: string, options: SummarizeOptions): string {
  return summarizeLocallyInternal(text, options, true);
}

function summarizeLocallyInternal(
  text: string,
  options: SummarizeOptions,
  ensureBiggerThanPrevious: boolean
): string {
  const source = text.replace(/\s+/g, ' ').trim();
  const sentences = splitSentences(source);
  if (sentences.length === 0) return source;

  // Transcrição sem pontuação: os trechos já vêm alinhados em
  // conjunções; dividir cada trecho em cláusulas só produz
  // fragmentos ("Centro e foi para um espaço menor..."). O trecho
  // inteiro é a unidade, e a compressão corta pelo teto.
  const unpunctuated =
    source.length > 300 && (source.match(/[.!?…]/g) ?? []).length < 2;
  const units: SummaryUnit[] = unpunctuated
    ? sentences.map((sentence, index) => ({
        text: sentence.replace(/[.!?…]+$/, '').trim(),
        sentence: index,
        fragment: false
      }))
    : buildUnits(sentences);
  if (units.length === 0) return source;
  // Fonte de uma frase só e já curta: não há compressão extrativa
  // honesta além de tirar a abertura de fala; devolver a frase limpa
  // é melhor que cortar palavras do meio da ideia.
  if (units.length === 1 && source.length <= 90) {
    return formatUnits(units, options);
  }

  const wanted = targetCount(units.length, options, sentences.length);
  const scored = scoreSentences(units.map(unit => unit.text));
  const selected: ScoredSentence[] = [];
  const covered = new Set<string>();

  // Cobertura do texto inteiro: o conteúdo é dividido em tantos
  // segmentos contíguos quantas unidades o resumo terá (começo, meio e
  // fim incluídos) e cada segmento entrega sua unidade mais
  // representativa, com penalidade para termos já cobertos e para
  // unidade longa demais — densidade importa quando a fonte é curta.
  for (let segment = 0; segment < wanted; segment += 1) {
    // O último segmento é sempre o terço final: mesmo no resumo curto
    // (2 unidades), a conclusão entra — começo e fim, não começo e meio.
    const from = segment === wanted - 1
      ? Math.min(
          scored.length - 1,
          Math.max(Math.floor((segment * scored.length) / wanted), Math.ceil((2 * scored.length) / 3))
        )
      : Math.floor((segment * scored.length) / wanted);
    const to = Math.max(from + 1, Math.floor(((segment + 1) * scored.length) / wanted));
    let best: ScoredSentence | undefined;
    let bestValue = -Infinity;
    for (const candidate of scored.slice(from, to)) {
      if (selected.includes(candidate)) continue;
      const fresh = candidate.tokens.filter(token => !covered.has(token)).length;
      const novelty = candidate.tokens.length ? fresh / candidate.tokens.length : 0;
      // Fragmento perde para cláusula completa do mesmo segmento:
      // resumo é frase inteira, não pedaço de frase com ponto final.
      // Fragmento juntável à vizinha (abaixo) perde menos que corte
      // pendurado no meio da ideia, que quase nunca entra.
      const dangling = /\b(que|e|mas|de|com|para|por|em|and|but|the|of|to|with|for)$/i
        .test(candidate.text.trim());
      const completeness = dangling
        ? 0.1
        : units[candidate.index].verbFragment
          ? 0.75
          : units[candidate.index].fragment
            ? 0.35
            : 1;
      // No último segmento, trecho mais perto do fim vale mais: é a
      // conclusão (data, decisão, resultado), não o meio dela.
      const conclusionBonus =
        segment === wanted - 1 ? 1 + 0.6 * (candidate.index / Math.max(scored.length - 1, 1)) : 1;
      const value =
        ((candidate.score * (0.45 + 0.55 * novelty)) / (1 + candidate.text.length / 160)) *
        completeness *
        conclusionBonus;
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
  const selectedIndexes = new Set(selected.map(sentence => sentence.index));
  const kept = selected.map(sentence => {
    const unit = units[sentence.index];
    let text = unit.text;
    // Fragmento que entrou pela relevância não sai sozinho: junta a
    // cláusula vizinha da mesma frase e vira frase completa
    // ("He rained from 1042 to 1066, rebuilt the Abbey...",
    // "Se as mudas vingarem, a cooperativa espera...").
    if (unit.fragment) {
      const before = units[sentence.index - 1];
      const after = units[sentence.index + 1];
      if (before && before.sentence === unit.sentence && !selectedIndexes.has(sentence.index - 1)) {
        text = `${before.text}, ${unit.text}`;
      } else if (after && after.sentence === unit.sentence && !selectedIndexes.has(sentence.index + 1)) {
        text = `${unit.text}, ${after.text}`;
      }
    }
    return {
      text,
      sentence: unit.sentence,
      fragment: unit.fragment,
      score: sentence.score,
      index: sentence.index
    };
  });

  // Compressão garantida: teto absoluto e relativo à fonte. Estourou,
  // saem primeiro as unidades de menor relevância do meio (começo e
  // fim ficam); restando 1 ou 2, elas mesmas são encurtadas por
  // cláusula. Nunca sai a fonte inteira nem só o começo literal.
  const ratio = source.length < 300
    ? MAX_SUMMARY_RATIO_SHORT_SOURCE[options.length]
    : MAX_SUMMARY_RATIO[options.length];
  const limit = Math.max(
    Math.min(MAX_SUMMARY_CHARS[options.length], Math.floor(source.length * ratio)),
    Math.min(source.length - 1, 70)
  );
  let guard = 0;
  while (formatUnits(kept, options).length > limit && guard < 60) {
    guard += 1;
    if (kept.length > 2) {
      let worstAt = 1;
      for (let i = 1; i < kept.length - 1; i += 1) {
        if (kept[i].score < kept[worstAt].score) worstAt = i;
      }
      kept.splice(worstAt, 1);
      continue;
    }
    // Encurta a unidade mais longa que não é a última: a conclusão
    // (data, decisão, resultado) é o que o resumo não pode perder
    // para caber num teto heurístico. Cortar palavras do meio da
    // ideia só quando o estouro é grande.
    const currentLength = formatUnits(kept, options).length;
    const allowWordTrim = currentLength > limit * 1.08;
    const order = kept
      .map((unit, index) => index)
      .sort((a, b) => kept[b].text.length - kept[a].text.length)
      .sort((a, b) => Number(a === kept.length - 1) - Number(b === kept.length - 1));
    let shortenedAny = false;
    for (const index of order) {
      if (index === kept.length - 1 && kept.length > 1 && currentLength <= limit * 1.2) continue;
      const shortened = shortenUnit(kept[index].text, allowWordTrim, index === kept.length - 1);
      if (shortened) {
        kept[index] = { ...kept[index], text: shortened };
        shortenedAny = true;
        break;
      }
    }
    // Última unidade protegida só enquanto outra encurta: se nada
    // mais encurta e ainda está acima do teto, ela encurta também
    // (com a cauda de data/número protegida dentro do encurtamento).
    if (!shortenedAny && kept.length > 1) {
      const lastIndex = kept.length - 1;
      const shortened = shortenUnit(kept[lastIndex].text, allowWordTrim, true);
      if (shortened) {
        kept[lastIndex] = { ...kept[lastIndex], text: shortened };
        shortenedAny = true;
      }
    }
    if (!shortenedAny) break;
  }

  // Tamanho pedido precisa aparecer no resultado: se o detalhado
  // ficou do tamanho do equilibrado (ou o equilibrado, do curto),
  // entram os melhores trechos que ficaram de fora, na ordem do
  // texto, até passar do tamanho anterior — sempre dentro do teto
  // deste tamanho. Fonte curta demais não tem o que acrescentar.
  const previous = PREVIOUS_LENGTH[options.length];
  if (ensureBiggerThanPrevious && previous && source.length >= 250) {
    const previousLength = summarizeLocallyInternal(
      text,
      { ...options, length: previous },
      true
    ).length;
    const goal = Math.min(limit, Math.ceil(previousLength * 1.12));
    if (formatUnits(kept, options).length < goal) {
      const keptIndexes = new Set(kept.map(unit => unit.index));
      const extras = scored
        .filter(candidate => !keptIndexes.has(candidate.index))
        .sort((a, b) => b.score - a.score);
      for (const extra of extras) {
        if (formatUnits(kept, options).length >= goal) break;
        const extraUnit = units[extra.index];
        let extraText = extraUnit.text;
        if (extraUnit.fragment) {
          const before = units[extra.index - 1];
          const after = units[extra.index + 1];
          if (before && before.sentence === extraUnit.sentence && !keptIndexes.has(extra.index - 1)) {
            extraText = `${before.text}, ${extraUnit.text}`;
          } else if (after && after.sentence === extraUnit.sentence && !keptIndexes.has(extra.index + 1)) {
            extraText = `${extraUnit.text}, ${after.text}`;
          } else {
            continue;
          }
        }
        const candidate = {
          text: extraText,
          sentence: extraUnit.sentence,
          fragment: extraUnit.fragment,
          score: extra.score,
          index: extra.index
        };
        let trial = [...kept, candidate].sort((a, b) => a.index - b.index);
        // Candidato que não cabe inteiro entra encurtado por cláusula,
        // em vez de o detalhado ficar do tamanho do equilibrado.
        let guardExtra = 0;
        while (formatUnits(trial, options).length > limit && guardExtra < 4) {
          guardExtra += 1;
          const shortened = shortenUnit(candidate.text, false);
          if (!shortened) break;
          candidate.text = shortened;
          trial = [...kept, candidate].sort((a, b) => a.index - b.index);
        }
        if (formatUnits(trial, options).length > limit) continue;
        kept.push(candidate);
        kept.sort((a, b) => a.index - b.index);
      }
    }
  }
  return formatUnits(kept, options);
}
