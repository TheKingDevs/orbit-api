import { createHash } from 'node:crypto';
import { markCacheHit } from '@utils/cacheHit.util';
import { DangerError, RateLimitError } from '@errors/index';
import { Logger } from '@utils/logger';
import { readTextWithLimit } from '@utils/responseLimit.util';

// IA de texto: cadeia de fontes gratuitas, sem depender de chave.
//
// Ordem da cadeia (a primeira que responder vence):
// 0. Reserva rápida autenticada, quando há chave no ambiente: ela
//    entra primeiro, não atrás das fontes anônimas. Em rede
//    compartilhada o teto anônimo pode já nascer esgotado e as
//    fontes sem chave consomem o orçamento da chamada antes de a
//    reserva concluir — a primeira chamada após a subida falhava
//    mesmo com chave válida configurada. Com chave, a resposta
//    confiável e rápida é o caminho principal; as fontes sem chave
//    viram reserva dela. Sem chave, nada muda: a cadeia começa nas
//    fontes anônimas, como sempre.
// 1. Fonte sem chave hospedada na Europa, que não usa o conteúdo
//    enviado para treinar modelos. Só entram os modelos que o
//    catálogo dela lista como gratuitos: os modelos pagos, sem
//    chave, têm apenas uma chamada de teste por rede — na prática,
//    indisponíveis para um serviço. O acesso anônimo permite poucas
//    chamadas por minuto por modelo, então o ritmo é controlado
//    aqui: modelo que já atingiu o ritmo do minuto é pulado na hora,
//    sem fazer o usuário esperar, e o próximo modelo (com ritmo
//    próprio) assume. Se houver chave dessa mesma fonte no ambiente,
//    os mesmos modelos gratuitos entram autenticados, com ritmo por
//    projeto muito maior e sem o teto anônimo por rede — continuam
//    gratuitos, nenhum modelo pago entra na cadeia. Só os dois
//    modelos gratuitos de conversa/resumo são usados: o terceiro
//    modelo gratuito da fonte só traduz e não segue instruções, e os
//    demais são pagos (anônimo neles é uma chamada de teste por rede,
//    que um serviço esgota na primeira visita e depois só recebe
//    recusa com espera de semanas).
// 2. Fonte sem chave de um modelo só, bem mais escassa: uma chamada
//    por vez, espaçamento longo entre chamadas e teto diário por rede.
//    Ela só entra se o espaço estiver livre neste instante — nunca
//    forma fila nem segura a resposta esperando o espaçamento.
// 3. Reserva autenticada de teto diário pequeno, só se houver chave
//    no ambiente: ela conta também tentativas que falham, então fica
//    por último e só entra quando o resto falhou ou a espera já
//    passou do orçamento do perfil.
//
// Nenhuma fonte que registre o conteúdo do usuário ou o use para
// treino/melhoria entra como caminho padrão.
//
// Proteções para não queimar cota nem travar o usuário:
// - cache curto em memória e deduplicação de pedidos idênticos;
// - ritmo local por modelo/fonte, respeitando os limites anônimos;
// - fonte que responde limite entra em pausa respeitando o tempo de
//   espera informado (com teto) e é pulada nas próximas chamadas;
// - recusa de acesso (401/403) e modelo que saiu do catálogo
//   (400/404/410) também pausam a fonte, mas não são limite de uso;
// - prazo total por chamada, repartido entre as fontes, com a próxima
//   fonte entrando em paralelo se a atual demorar (hedge escalonado);
// - resposta só com raciocínio é descartada, nunca entregue;
// - se todas falharem, uma única mensagem profissional, com o tempo
//   de espera real quando ele é conhecido — sem bastidor, sem texto
//   inventado.
//
// A chave opcional da reserva é lida do ambiente a cada chamada e
// nunca vai para log ou resposta. Nenhum nome de serviço interno vai
// para o usuário.
export type TextAiProfile = 'rapido' | 'equilibrado' | 'resumo';

const MAX_RESPONSE_BYTES = 1024 * 1024;
const CACHE_TTL_MS = 5 * 60_000;
const CACHE_MAX_ENTRIES = 200;
const COOLDOWN_MAX_MS = 6 * 60 * 60_000;
// Recusa de acesso pausa por pouco tempo: se o bloqueio for resolvido,
// a fonte volta a ser tentada sem esperar horas. Repetir a cada
// chamada só geraria a mesma recusa e somaria latência.
const ACCESS_DENIED_COOLDOWN_MS = 15 * 60_000;
// Modelo fora do catálogo: pausa maior, o catálogo roda devagar.
const MODEL_GONE_COOLDOWN_MS = 30 * 60_000;
// Reserva sem tempo de espera informado: pausa maior para não queimar
// o teto diário dela com tentativas repetidas a cada minuto.
const RESERVE_QUOTA_COOLDOWN_MS = 5 * 60_000;
// Espera informada de horas/semanas na fonte sem chave não é a janela
// do minuto: é o teto do período da rede esgotado (em rede
// compartilhada, esgotado por outros serviços). Repetir a cada minuto
// só soma latência e mantém a rede marcada; a fonte é retestada a
// cada meia hora, sem condenar o caminho pelo período inteiro caso o
// teto vire antes.
const POOL_EXHAUSTED_COOLDOWN_MS = 30 * 60_000;
// Fonte escassa recusando o modelo do próprio catálogo é quebra dela,
// não limite: retestar a cada meia hora gastaria o espaço diário dela
// à toa. Pausa de duas horas e ela volta sozinha quando se corrigir.
const SCARCE_BROKEN_COOLDOWN_MS = 2 * 60 * 60_000;

// Ritmo anônimo da primeira fonte: poucas chamadas por minuto por
// modelo. Controlado localmente para pular o modelo cheio em vez de
// gastar a chamada e receber recusa.
const KEYLESS_A_LIMIT_PER_MINUTE = 2;
const KEYLESS_A_WINDOW_MS = 60_000;

// Ritmo anônimo da segunda fonte: uma chamada por vez, espaçamento
// mínimo entre chamadas, teto diário por rede e teto de tamanho do
// pedido. Sem espaço livre, ela é simplesmente pulada.
const KEYLESS_B_SPACING_MS = 45_000;
const KEYLESS_B_DAILY_LIMIT = 100;
const KEYLESS_B_MAX_PROMPT_CHARS = 15_500;

const UNAVAILABLE_MESSAGE =
  'A IA de texto está temporariamente indisponível. Tente novamente em instantes.';

interface TextSource {
  id: string;
  url: string;
  model: string;
  /** 0 = modelos sem chave, 1 = fonte escassa sem chave, 2 = reserva. */
  stage: 0 | 1 | 2;
  apiKey?: string;
  extraHeaders?: Record<string, string>;
  extraBody?: Record<string, unknown>;
  /** Teto de saída próprio, quando menor que o do perfil. */
  maxOutputTokens?: number;
  /** Prazo próprio da tentativa, quando diferente do estágio. */
  attemptMs?: number;
  /**
   * Pausa de cota como reserva autenticada, mesmo entrando no
   * estágio principal: limite dela não é a janela curta da fonte
   * anônima, e repetir a cada minuto queimaria o teto diário.
   */
  reserveQuotaCooldown?: boolean;
}

function envKey(...names: string[]): string | undefined {
  for (const name of names) {
    const key = process.env[name]?.trim();
    if (key) return key;
  }
  return undefined;
}

// Grafias alternativas aceitas para a mesma chave, nome canônico
// primeiro: se o painel foi preenchido com outra grafia, a chave
// precisa valer igual, sem depender de renomear a variável.
function reserveKey(): string | undefined {
  return envKey('OPENROUTER_APIKEY', 'OPENROUTER_API_KEY', 'OPENROUTERAPIKEY', 'OPENROUTER_KEY');
}

function keylessAKey(): string | undefined {
  return envKey(
    'OVH_AI_ENDPOINTS_ACCESS_TOKEN',
    'OVH_APIKEY',
    'OVHAPIKEY',
    'OVH_ACCESS_TOKEN',
    'OVH_AI_ENDPOINTS_TOKEN',
    'OVH_TOKEN'
  );
}

function fastReserveKey(): string | undefined {
  return envKey('GROQ_API_KEY', 'GROQ_APIKEY', 'GROQAPIKEY', 'GROQ_KEY', 'GROQ_API_TOKEN');
}

function textAiDeadlineMs(profile: TextAiProfile): number {
  const parsed = Number(process.env.TEXT_AI_TIMEOUT_MS);
  const fromEnv = Number.isFinite(parsed) && parsed >= 1_000 ? Math.floor(parsed) : undefined;
  return fromEnv ?? PROFILE_TIMING[profile].deadlineMs;
}

// Modelos gratuitos da primeira fonte, por perfil. São modelos que
// raciocinam antes de responder: o teto de saída de cada perfil
// precisa cobrir o raciocínio mais a resposta, senão a resposta vem
// vazia e é descartada. Cada modelo tem ritmo anônimo próprio, então
// a lista também multiplica a capacidade por minuto sem chave.
// "resumo" começa pelo modelo feito para resumir; "equilibrado", pelo
// de contexto maior.
const KEYLESS_A_MODELS: Record<TextAiProfile, string[]> = {
  rapido: ['Olala-v1.0-mini-7A1B', 'Olala-v1.0-summarise'],
  // Equilibrado usa os mesmos modelos gratuitos; o que muda é o
  // orçamento (mais texto de saída e prazo maior), não um modelo pago.
  equilibrado: ['Olala-v1.0-mini-7A1B', 'Olala-v1.0-summarise'],
  resumo: ['Olala-v1.0-summarise', 'Olala-v1.0-mini-7A1B']
};

// Reserva rápida autenticada: modelos gratuitos dela, por perfil. O
// esforço de raciocínio baixo encurta a resposta nos perfis leves.
const FAST_RESERVE_MODELS: Record<TextAiProfile, string> = {
  rapido: 'openai/gpt-oss-20b',
  equilibrado: 'openai/gpt-oss-120b',
  resumo: 'openai/gpt-oss-20b'
};

/**
 * Ritmo por perfil. O próximo modelo sem chave entra em paralelo
 * (hedge escalonado) se o atual não responder no prazo curto: a cauda
 * lenta de um modelo não segura a resposta, mas também não dispara
 * todos os modelos de uma vez queimando o ritmo de cada um. As fontes
 * seguintes só entram quando as anteriores falham ou a espera já
 * passou do orçamento do perfil. Teto de saída menor no perfil
 * rápido/resumo: gerar menos texto é o que mais encurta a resposta.
 */
interface ProfileTiming {
  maxOutputTokens: number;
  primaryAttemptMs: number;
  hedgeMs: number;
  reserveAfterMs: number;
  reserveAttemptMs: number;
  deadlineMs: number;
}
export const PROFILE_TIMING: Record<TextAiProfile, ProfileTiming> = {
  // Hedge tardio de propósito: cada modelo lançado consome o ritmo
  // anônimo da rede (poucas chamadas por minuto e teto do período),
  // mesmo abortado depois. Disparar o segundo modelo cedo demais
  // fazia uma única pergunta lenta queimar o ritmo de todos os
  // modelos e a pergunta seguinte já nascer sem fonte.
  rapido: { maxOutputTokens: 1_600, primaryAttemptMs: 11_000, hedgeMs: 6_500, reserveAfterMs: 9_000, reserveAttemptMs: 6_000, deadlineMs: 16_000 },
  // Equilibrado começa pelo modelo mais lento e gera mais texto
  // (raciocínio + resposta): com o mesmo prazo do rápido, a tentativa
  // principal era abortada aos 10s, o segundo modelo só entrava aos
  // 5s e o terceiro aos 10s com 5s de orçamento — ninguém terminava
  // e o perfil falhava sempre, mesmo com as fontes respondendo.
  // Prazo e tentativa acompanham o tempo real de geração desse
  // perfil; o próximo modelo entra na corrida sem queimar o ritmo
  // anônimo da rede à toa.
  equilibrado: { maxOutputTokens: 1_800, primaryAttemptMs: 15_000, hedgeMs: 6_000, reserveAfterMs: 11_000, reserveAttemptMs: 8_000, deadlineMs: 20_000 },
  resumo: { maxOutputTokens: 1_200, primaryAttemptMs: 11_000, hedgeMs: 5_000, reserveAfterMs: 8_000, reserveAttemptMs: 5_000, deadlineMs: 13_000 }
};

const KEYLESS_A_URL = 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions';

function buildSources(profile: TextAiProfile): TextSource[] {
  const sources: TextSource[] = [];

  // Reserva rápida autenticada primeiro quando há chave: atrás das
  // fontes anônimas, ela só entrava depois do orçamento do perfil
  // (9–11s) e a primeira chamada após a subida estourava o prazo
  // com as fontes esgotadas, mesmo respondendo em menos de 1s
  // quando finalmente era chamada. O prazo próprio dela continua o
  // de reserva: se travar, a próxima fonte entra pelo hedge/falha
  // sem segurar a chamada pelo prazo de modelo principal.
  const fastReserve = fastReserveKey();
  if (fastReserve) {
    sources.push({
      id: `fast-reserve:${FAST_RESERVE_MODELS[profile]}`,
      url: 'https://api.groq.com/openai/v1/chat/completions',
      model: FAST_RESERVE_MODELS[profile],
      stage: 0,
      apiKey: fastReserve,
      attemptMs: PROFILE_TIMING[profile].reserveAttemptMs,
      reserveQuotaCooldown: true,
      extraBody: {
        reasoning_effort: profile === 'equilibrado' ? 'medium' : 'low'
      }
    });
  }

  const keyedKey = keylessAKey();
  if (keyedKey) {
    // Com chave, os mesmos modelos gratuitos entram autenticados
    // (ritmo por projeto, sem o teto anônimo da rede) e a versão
    // anônima deles nem é tentada: seria a mesma geração, só que
    // queimando o teto compartilhado da rede.
    sources.push(...KEYLESS_A_MODELS[profile].map(model => ({
      id: `keyed-a:${model}`,
      url: KEYLESS_A_URL,
      model,
      stage: 0 as const,
      apiKey: keyedKey
    })));
  } else {
    sources.push(...KEYLESS_A_MODELS[profile].map(model => ({
      id: `keyless-a:${model}`,
      url: KEYLESS_A_URL,
      model,
      stage: 0 as const
    })));
  }

  sources.push({
    id: 'keyless-b',
    url: 'https://text.pollinations.ai/openai',
    // Nome válido do catálogo da fonte; o apelido antigo passou a ser
    // recusado como modelo inválido.
    model: 'openai-fast',
    stage: 1,
    // Fonte de reserva: teto menor encurta a geração dela, que entra
    // tarde na corrida e tem pouco orçamento até o prazo do perfil.
    maxOutputTokens: 1_200
  });

  const reserve = reserveKey();
  if (reserve) {
    const referer = envKey('PUBLIC_BASE_URL');
    sources.push({
      id: 'reserve:free-router',
      url: 'https://openrouter.ai/api/v1/chat/completions',
      model: 'openrouter/free',
      stage: 2,
      apiKey: reserve,
      extraHeaders: {
        'X-Title': 'Orbit API',
        ...(referer ? { 'HTTP-Referer': referer } : {})
      },
      // Só rotas que não coletam o conteúdo para treino/registro.
      extraBody: { provider: { data_collection: 'deny' } }
    });
  }

  return sources;
}

function extractChatContent(data: unknown): string | undefined {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return undefined;
  const choices = (data as Record<string, unknown>).choices;
  if (!Array.isArray(choices) || choices.length === 0) return undefined;
  const message = (choices[0] as Record<string, unknown> | null)?.message;
  if (!message || typeof message !== 'object') return undefined;
  const content = (message as Record<string, unknown>).content;
  let text: string | undefined;
  if (typeof content === 'string' && content.trim()) text = content.trim();
  else if (Array.isArray(content)) {
    const joined = content
      .map(part =>
        part && typeof part === 'object' && typeof (part as Record<string, unknown>).text === 'string'
          ? ((part as Record<string, unknown>).text as string)
          : ''
      )
      .join('')
      .trim();
    if (joined) text = joined;
  }
  if (!text) return undefined;
  // Raciocínio embutido no conteúdo nunca vaza: remove o bloco e, se
  // só havia raciocínio, a resposta conta como falha da fonte.
  const withoutThinking = text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  return withoutThinking || undefined;
}

class SourceFailure extends Error {
  constructor(
    readonly status: number | undefined,
    readonly retryAfterMs: number | undefined
  ) {
    super(`source failure ${status ?? 'network'}`);
  }
}

function parseRetryAfterMs(response: Response, raw: string): number | undefined {
  const header = response.headers.get('retry-after');
  const headerSeconds = header ? Number(header) : NaN;
  if (Number.isFinite(headerSeconds) && headerSeconds > 0) return headerSeconds * 1_000;
  if (header) {
    const dateMs = Date.parse(header);
    if (Number.isFinite(dateMs) && dateMs > Date.now()) return dateMs - Date.now();
  }
  try {
    const data = JSON.parse(raw) as Record<string, unknown>;
    const error = data?.error as Record<string, unknown> | undefined;
    const metadata = error?.metadata as Record<string, unknown> | undefined;
    const seconds = Number(
      error?.retry_after ?? data?.retry_after ?? metadata?.retry_after_seconds
    );
    if (Number.isFinite(seconds) && seconds > 0) return seconds * 1_000;
  } catch {
    // corpo não é JSON: sem tempo de espera informado
  }
  return undefined;
}

async function askSource(
  source: TextSource,
  prompt: string,
  signal: AbortSignal,
  maxOutputTokens: number
): Promise<string> {
  let response: Response;
  try {
    response = await fetch(source.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...(source.apiKey ? { Authorization: `Bearer ${source.apiKey}` } : {}),
        ...source.extraHeaders
      },
      body: JSON.stringify({
        model: source.model,
        messages: [{ role: 'user', content: prompt }],
        max_tokens: maxOutputTokens,
        ...source.extraBody
      }),
      signal
    });
  } catch {
    throw new SourceFailure(undefined, undefined);
  }

  const raw = await readTextWithLimit(response, MAX_RESPONSE_BYTES).catch(() => '');
  if (!response.ok) {
    throw new SourceFailure(response.status, parseRetryAfterMs(response, raw));
  }

  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    data = null;
  }
  // Resposta só com raciocínio (sem conteúdo final) conta como falha da
  // fonte: o raciocínio nunca vaza para o usuário.
  const text = extractChatContent(data);
  if (!text) throw new SourceFailure(response.status, undefined);
  return text;
}

// Pausa por fonte após limite/recusa, para as próximas chamadas pularem
// direto para a próxima fonte em vez de repetir a falha e queimar
// cota. O motivo da pausa fica guardado: só pausa por limite conta
// como espera conhecida no erro final.
type CooldownKind = 'quota' | 'access' | 'gone';
interface Cooldown { until: number; kind: CooldownKind }
const cooldownUntil = new Map<string, Cooldown>();

function cooldownFor(
  failure: SourceFailure,
  source: TextSource
): { ms: number; kind: CooldownKind } | undefined {
  if (failure.status === 429 || failure.status === 402) {
    const isReserve = source.stage === 2 || source.reserveQuotaCooldown === true;
    const fallback =
      isReserve ? RESERVE_QUOTA_COOLDOWN_MS
      : source.stage === 1 ? KEYLESS_B_SPACING_MS
      : KEYLESS_A_WINDOW_MS;
    // O tempo informado pela primeira fonte tem dois regimes: espera
    // curta é a janela do minuto (teto dela: pouco mais de um
    // minuto, mesmo que ela informe mais); espera de horas ou
    // semanas é o teto do período da rede esgotado — em rede
    // compartilhada, esgotado por outros serviços antes mesmo de
    // este chamar. Nesse regime, repetir a cada minuto só soma
    // latência a toda pergunta e mantém a rede marcada: pausa de
    // meia hora e reteste, sem condenar o caminho pelo período
    // inteiro. Nas outras fontes o tempo informado é respeitado,
    // com teto.
    if (source.stage === 0 && (failure.retryAfterMs ?? 0) > 60 * 60_000) {
      return { ms: POOL_EXHAUSTED_COOLDOWN_MS, kind: 'quota' };
    }
    const cap =
      isReserve ? COOLDOWN_MAX_MS
      : source.stage === 0 ? KEYLESS_A_WINDOW_MS + 5_000
      : 60 * 60_000;
    return { ms: Math.min(failure.retryAfterMs ?? fallback, cap), kind: 'quota' };
  }
  if (failure.status === 401 || failure.status === 403) {
    return {
      ms: Math.min(failure.retryAfterMs ?? ACCESS_DENIED_COOLDOWN_MS, COOLDOWN_MAX_MS),
      kind: 'access'
    };
  }
  if (failure.status === 400 || failure.status === 404 || failure.status === 410) {
    // A fonte escassa recusando o modelo do próprio catálogo é quebra
    // dela: pausa longa para não gastar o espaço diário retestando.
    return {
      ms: source.stage === 1 ? SCARCE_BROKEN_COOLDOWN_MS : MODEL_GONE_COOLDOWN_MS,
      kind: 'gone'
    };
  }
  return undefined;
}

// Ritmo local da primeira fonte: instantes das tentativas recentes por
// modelo (tentativa conta, mesmo abortada — a fonte a viu).
const keylessAAttempts = new Map<string, number[]>();

// Espaço da segunda fonte: uma chamada por vez, espaçamento e teto
// diário controlados aqui para nunca formar fila nem estourar o teto.
const keylessBState = { busy: false, lastStartedAt: 0, day: '', count: 0 };

function keylessBDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

/**
 * Tenta reservar o espaço da fonte escassa. Devolve 0 se reservou, ou
 * quantos ms faltam para o próximo espaço (sem reservar nada).
 */
function claimKeylessB(prompt: string, now: number): number {
  if (prompt.length > KEYLESS_B_MAX_PROMPT_CHARS) return Number.POSITIVE_INFINITY;
  const day = keylessBDay(now);
  if (keylessBState.day !== day) {
    keylessBState.day = day;
    keylessBState.count = 0;
  }
  if (keylessBState.count >= KEYLESS_B_DAILY_LIMIT) {
    const midnightUtc = Date.parse(`${day}T00:00:00.000Z`) + 24 * 60 * 60_000;
    return Math.max(1_000, midnightUtc - now);
  }
  const spacingWait = keylessBState.lastStartedAt + KEYLESS_B_SPACING_MS - now;
  if (keylessBState.busy || spacingWait > 0) return Math.max(1_000, spacingWait);
  keylessBState.busy = true;
  keylessBState.lastStartedAt = now;
  keylessBState.count += 1;
  return 0;
}

interface CacheEntry {
  text: string;
  expiresAt: number;
}
// Rotação do modelo inicial entre chamadas: sem ela, toda chamada
// começa pelo mesmo modelo, esgota o ritmo dele primeiro e deixa os
// outros ociosos — a capacidade por minuto é a soma dos modelos.
let primaryRotation = 0;
const answerCache = new Map<string, CacheEntry>();
const inFlight = new Map<string, Promise<string>>();

function cacheKey(profile: TextAiProfile, prompt: string, cacheVersion = ''): string {
  return createHash('sha256')
    .update(profile).update('\0').update(cacheVersion).update('\0').update(prompt)
    .digest('hex');
}

interface AttemptOutcome {
  source: TextSource;
  text?: string;
  failure?: SourceFailure;
  /** Abortada por nós (perdeu a corrida ou estourou o prazo da tentativa). */
  abortedByUs: boolean;
  timedOut: boolean;
}

async function askThroughChain(prompt: string, profile: TextAiProfile): Promise<string> {
  const timing = { ...PROFILE_TIMING[profile] };
  // Ajuste fino sem novo deploy (e prazos curtos em teste).
  const hedgeOverride = Number(process.env.TEXT_AI_HEDGE_MS);
  if (Number.isFinite(hedgeOverride) && hedgeOverride >= 0) timing.hedgeMs = hedgeOverride;
  const reserveOverride = Number(process.env.TEXT_AI_RESERVE_AFTER_MS);
  if (Number.isFinite(reserveOverride) && reserveOverride >= 0) timing.reserveAfterMs = reserveOverride;
  const startedAt = Date.now();
  const deadline = startedAt + textAiDeadlineMs(profile);
  let earliestWaitMs: number | undefined;

  const noteWait = (waitMs: number | undefined) => {
    // Só espera curta e real vira tempo de espera para o usuário;
    // pausa longa de cota esgotada não é "tente em X".
    if (waitMs !== undefined && Number.isFinite(waitMs) && waitMs > 0 && waitMs <= 10 * 60_000) {
      const capped = Math.min(waitMs, COOLDOWN_MAX_MS);
      earliestWaitMs = earliestWaitMs === undefined ? capped : Math.min(earliestWaitMs, capped);
    }
  };

  const allSources = buildSources(profile);
  const stageZero = allSources.filter(source => source.stage === 0);
  // A reserva autenticada fica sempre na frente; a rotação do modelo
  // inicial vale só para os modelos seguintes, cuja capacidade por
  // minuto é a soma dos ritmos individuais.
  const fastFirst = stageZero.filter(source => source.id.startsWith('fast-reserve:'));
  const rotatable = stageZero.filter(source => !source.id.startsWith('fast-reserve:'));
  const offset = rotatable.length > 0 ? primaryRotation % rotatable.length : 0;
  primaryRotation += 1;
  const primaries = [
    ...fastFirst,
    ...rotatable.slice(offset),
    ...rotatable.slice(0, offset)
  ];
  const fallbacks = allSources.filter(source => source.stage > 0);

  const controllers = new Map<string, AbortController>();
  const pending = new Map<string, Promise<AttemptOutcome>>();
  const launched = new Set<string>();
  let primariesLaunched = 0;
  let primariesFailed = 0;
  let fallbacksLaunched = 0;

  /**
   * Verifica pausa/ritmo/espaço e registra a tentativa. Devolve false
   * (sem chamar a rede) quando a fonte está pausada ou sem ritmo —
   * nesse caso a espera conhecida fica anotada para o erro final.
   */
  const claim = (source: TextSource): boolean => {
    const now = Date.now();
    const cooldown = cooldownUntil.get(source.id);
    if (cooldown && cooldown.until > now) {
      if (cooldown.kind === 'quota') noteWait(cooldown.until - now);
      return false;
    }
    if (source.stage === 0 && !source.apiKey) {
      const recent = (keylessAAttempts.get(source.model) ?? [])
        .filter(at => now - at < KEYLESS_A_WINDOW_MS);
      if (recent.length >= KEYLESS_A_LIMIT_PER_MINUTE) {
        keylessAAttempts.set(source.model, recent);
        noteWait(recent[0] + KEYLESS_A_WINDOW_MS - now);
        return false;
      }
      recent.push(now);
      keylessAAttempts.set(source.model, recent);
    }
    if (source.stage === 1) {
      const waitMs = claimKeylessB(prompt, now);
      if (waitMs > 0) {
        noteWait(waitMs);
        return false;
      }
    }
    return true;
  };

  const launch = (source: TextSource): boolean => {
    if (launched.has(source.id)) return false;
    launched.add(source.id);
    if (source.stage === 0) primariesLaunched += 1;
    else fallbacksLaunched += 1;
    if (!claim(source)) {
      // Pulada sem rede: conta como falha para a cadeia avançar já.
      if (source.stage === 0) primariesFailed += 1;
      return false;
    }
    const controller = new AbortController();
    controllers.set(source.id, controller);
    const attemptMs =
      source.attemptMs ??
      (source.stage === 0 ? timing.primaryAttemptMs : timing.reserveAttemptMs);
    const budgetMs = Math.max(500, Math.min(attemptMs, deadline - Date.now()));
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, budgetMs);
    timer.unref?.();
    const attempt = askSource(
      source,
      prompt,
      controller.signal,
      Math.min(timing.maxOutputTokens, source.maxOutputTokens ?? timing.maxOutputTokens)
    )
      .then((text): AttemptOutcome => ({ source, text, abortedByUs: false, timedOut: false }))
      .catch((error): AttemptOutcome => ({
        source,
        failure: error instanceof SourceFailure ? error : new SourceFailure(undefined, undefined),
        abortedByUs: controller.signal.aborted && !timedOut,
        timedOut
      }))
      .finally(() => {
        clearTimeout(timer);
        if (source.stage === 1) keylessBState.busy = false;
      });
    pending.set(source.id, attempt);
    return true;
  };

  const nextPrimary = (): TextSource | undefined =>
    primaries.find(source => !launched.has(source.id));
  const nextFallback = (): TextSource | undefined =>
    fallbacks.find(source => !launched.has(source.id));

  // Lança a próxima fonte da fila; se ela for pulada sem rede, avança
  // para a seguinte na mesma hora (sem esperar hedge nem prazo).
  const launchNextPrimary = (): void => {
    let source = nextPrimary();
    while (source && !launch(source)) source = nextPrimary();
  };
  const launchNextFallback = (): void => {
    let source = nextFallback();
    while (source && !launch(source)) source = nextFallback();
  };

  const abortOthers = (winnerId: string): void => {
    for (const [id, controller] of controllers) {
      if (id !== winnerId) controller.abort();
    }
  };

  try {
    launchNextPrimary();
    if (pending.size === 0) launchNextFallback();

    while (pending.size > 0) {
      const now = Date.now();
      const elapsed = now - startedAt;
      // Próximo evento programado: hedge escalonado do próximo modelo,
      // entrada da próxima fonte ou o prazo total — o que vier antes.
      const wakeups: number[] = [deadline - now];
      if (nextPrimary()) wakeups.push(Math.max(0, timing.hedgeMs * primariesLaunched - elapsed));
      if (nextFallback()) {
        const fallbackAt = timing.reserveAfterMs + timing.hedgeMs * fallbacksLaunched;
        wakeups.push(Math.max(0, fallbackAt - elapsed));
      }
      const waitMs = Math.max(0, Math.min(...wakeups));

      const outcome = await Promise.race([
        ...pending.values(),
        new Promise<undefined>(resolve => {
          const timer = setTimeout(() => resolve(undefined), waitMs);
          timer.unref?.();
        })
      ]);

      if (outcome === undefined) {
        const elapsedNow = Date.now() - startedAt;
        if (Date.now() >= deadline) break;
        if (nextPrimary() && elapsedNow >= timing.hedgeMs * primariesLaunched) {
          launchNextPrimary();
        }
        if (
          nextFallback() &&
          elapsedNow >= timing.reserveAfterMs + timing.hedgeMs * fallbacksLaunched
        ) {
          launchNextFallback();
        }
        if (pending.size === 0) launchNextFallback();
        continue;
      }

      pending.delete(outcome.source.id);
      if (outcome.text) {
        cooldownUntil.delete(outcome.source.id);
        abortOthers(outcome.source.id);
        return outcome.text;
      }
      if (outcome.abortedByUs) continue;

      const failure = outcome.failure ?? new SourceFailure(undefined, undefined);
      const pause = cooldownFor(failure, outcome.source);
      if (pause) {
        cooldownUntil.set(outcome.source.id, { until: Date.now() + pause.ms, kind: pause.kind });
        if (pause.kind === 'quota') noteWait(pause.ms);
      }
      Logger.warning(
        // Só no log do servidor: qual fonte falhou, para diagnóstico.
        // Para o usuário vai apenas a mensagem profissional.
        `Fonte de IA de texto indisponível (${outcome.source.id}, HTTP ${failure.status ?? 'rede'}); tentando a próxima.`,
        'IA'
      );

      if (outcome.source.stage === 0) {
        primariesFailed += 1;
        // Falha rápida não espera o hedge: o próximo modelo entra já.
        launchNextPrimary();
        // Fontes seguintes entram quando os modelos acabaram.
        if (primariesFailed >= primaries.length) launchNextFallback();
      } else {
        launchNextFallback();
      }
      if (pending.size === 0 && nextPrimary()) launchNextPrimary();
      if (pending.size === 0) launchNextFallback();
    }
  } finally {
    abortOthers('');
  }

  if (earliestWaitMs !== undefined) {
    const retrySeconds = Math.max(1, Math.ceil(earliestWaitMs / 1_000));
    throw new RateLimitError(UNAVAILABLE_MESSAGE, retrySeconds);
  }
  throw new DangerError(UNAVAILABLE_MESSAGE, 503);
}

/**
 * Pergunta à IA de texto e devolve só o texto da resposta.
 * `cacheVersion` separa respostas de estratégias diferentes do mesmo
 * prompt: mudar a estratégia invalida o cache na hora, sem esperar o
 * TTL nem depender de reinício do processo.
 */
export async function askTextAi(
  prompt: string,
  profile: TextAiProfile = 'rapido',
  cacheVersion = ''
): Promise<string> {
  const key = cacheKey(profile, prompt, cacheVersion);
  const cached = answerCache.get(key);
  if (cached && cached.expiresAt > Date.now()) { markCacheHit(); return cached.text; }
  if (cached) answerCache.delete(key);

  const pending = inFlight.get(key);
  if (pending) return pending;

  // Janela de ritmo abrindo em poucos segundos: esperar aqui dentro
  // e tentar uma vez mais é melhor que devolver indisponibilidade
  // para o usuário repetir o pedido na mão. Espera longa, não: ela
  // volta como tempo de espera real no erro.
  const attempt = async (): Promise<string> => {
    try {
      return await askThroughChain(prompt, profile);
    } catch (error) {
      const waitSeconds = (error as { retryAfterSeconds?: number }).retryAfterSeconds;
      if (waitSeconds === undefined || waitSeconds > 8) throw error;
      await new Promise(resolve => setTimeout(resolve, waitSeconds * 1_000 + 250));
      return askThroughChain(prompt, profile);
    }
  };
  const request = attempt()
    .then(text => {
      if (answerCache.size >= CACHE_MAX_ENTRIES) {
        const oldest = answerCache.keys().next().value;
        if (oldest) answerCache.delete(oldest);
      }
      answerCache.set(key, { text, expiresAt: Date.now() + CACHE_TTL_MS });
      return text;
    })
    .finally(() => {
      inFlight.delete(key);
    });
  inFlight.set(key, request);
  return request;
}

/** Limpa cache/pausas/ritmo entre testes. */
export function resetTextAiStateForTests(): void {
  answerCache.clear();
  inFlight.clear();
  cooldownUntil.clear();
  keylessAAttempts.clear();
  primaryRotation = 0;
  keylessBState.busy = false;
  keylessBState.lastStartedAt = 0;
  keylessBState.day = '';
  keylessBState.count = 0;
}
