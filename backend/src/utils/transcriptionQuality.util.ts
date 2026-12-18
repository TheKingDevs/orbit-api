/**
 * Detector de transcrição degenerada: o motor local às vezes entra em
 * loop e devolve a mesma frase/palavra repetida dezenas de vezes, sem
 * relação com o áudio. Isso nunca é sucesso — quem chama tenta de
 * novo em trechos ou responde erro simples, e o texto repetitivo não
 * entra no cache nem vira resumo.
 */
export function isDegenerateTranscript(text: string): boolean {
  // Loop de um caractere só ("dddd…") ou token gigante sem espaços:
  // não é fala em nenhum idioma, mesmo com poucas palavras no total.
  if (/(.)\1{15,}/u.test(text)) return true;
  if (text.split(/\s+/).some(token => token.length >= 40)) return true;

  const words = text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .match(/[\p{L}\p{N}]+/gu) ?? [];
  if (words.length < 20) {
    // Texto curto só é loop quando é a mesma palavra/frase repetida.
    if (words.length >= 8 && new Set(words).size <= 2) return true;
    return false;
  }

  const uniqueRatio = new Set(words).size / words.length;
  if (uniqueRatio < 0.22) return true;

  // Trigrama mais repetido cobrindo boa parte do texto = loop.
  const trigrams = new Map<string, number>();
  for (let i = 0; i + 2 < words.length; i += 1) {
    const key = `${words[i]} ${words[i + 1]} ${words[i + 2]}`;
    trigrams.set(key, (trigrams.get(key) ?? 0) + 1);
  }
  const topTrigram = Math.max(0, ...trigrams.values());
  if (topTrigram >= 4 && (topTrigram * 3) / words.length > 0.35) return true;

  // Mesma frase repetida dominando o resultado.
  const sentences = text
    .split(/[.!?…\n]+/)
    .map(sentence => sentence.trim().toLowerCase().replace(/\s+/g, ' '))
    .filter(sentence => sentence.length >= 8);
  if (sentences.length >= 4) {
    const counts = new Map<string, number>();
    for (const sentence of sentences) counts.set(sentence, (counts.get(sentence) ?? 0) + 1);
    const topSentence = Math.max(0, ...counts.values());
    if (topSentence >= 3 && topSentence / sentences.length > 0.5) return true;
  }

  return false;
}

/** Energia do áudio: silêncio/ruído de fundo não tem fala para reconhecer. */
export function audioRms(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  // Amostra espaçada: basta para decidir silêncio sem varrer tudo.
  const step = Math.max(1, Math.floor(samples.length / 20_000));
  let count = 0;
  for (let i = 0; i < samples.length; i += step) {
    sum += samples[i] * samples[i];
    count += 1;
  }
  return Math.sqrt(sum / Math.max(1, count));
}

/**
 * Corta silêncio das pontas (com folga): cauda silenciosa longa é um
 * gatilho conhecido de loop do reconhecedor, que inventa texto onde
 * não há fala.
 */
export function trimSilence(samples: Float32Array, sampleRate: number): Float32Array {
  const threshold = 0.01;
  const pad = Math.floor(sampleRate * 0.25);
  let start = 0;
  while (start < samples.length && Math.abs(samples[start]) < threshold) start += 1;
  let end = samples.length;
  while (end > start && Math.abs(samples[end - 1]) < threshold) end -= 1;
  if (start >= end) return samples;
  return samples.subarray(Math.max(0, start - pad), Math.min(samples.length, end + pad));
}
