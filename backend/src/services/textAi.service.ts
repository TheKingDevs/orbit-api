import { createHash } from 'node:crypto';
import { markCacheHit } from '@utils/cacheHit.util';
import { DangerError, RateLimitError } from '@errors/index';
import { Logger } from '@utils/logger';
import { readTextWithLimit } from '@utils/responseLimit.util';

// IA de texto: cadeia de fontes gratuitas autenticadas, em ordem fixa.
// A fonte primária oferece modelos gratuitos por tempo limitado; nem
// todos servem para conteúdo de usuário (alguns usam os dados para
// melhorar o modelo, outros são de teste e proíbem dado pessoal), por
// isso só entram os modelos gratuitos com retenção zero documentada.
// A fonte reserva usa um roteador que escolhe um modelo gratuito atual,
// o que sobrevive à rotação da lista; o teto dela é por requisição
// (por minuto e por dia, contando também tentativas que falham), então
// ela é reserva de verdade: só é chamada quando a primária falha.
//
// Proteções para não queimar cota nem travar o usuário:
// - cache curto em memória e deduplicação de pedidos idênticos;
// - fonte que responde limite entra em pausa respeitando o tempo de
//   espera informado (com teto) e é pulada nas próximas chamadas;
// - recusa de acesso (401/403) e modelo que saiu da lista gratuita
//   (404/410) também pausam a fonte, mas não são limite de uso: o
//   erro final só fala em limite quando alguma fonte respondeu limite
//   de verdade. Misturar as causas fazia conta nova ver "limite
//   atingido" por horas quando o problema era acesso/configuração;
// - prazo total por chamada, repartido entre as fontes;
// - se todas falharem, erro honesto (limite com tempo de espera real,
//   indisponibilidade ou falta de configuração) — nunca texto inventado.
//
// Chaves são lidas do ambiente a cada chamada e nunca vão para log ou
// resposta. Nenhum nome de serviço interno vai para o usuário.
export type TextAiProfile = 'rapido' | 'equilibrado' | 'resumo';

const MAX_RESPONSE_BYTES = 1024 * 1024;
const CACHE_TTL_MS = 5 * 60_000;
const CACHE_MAX_ENTRIES = 200;
const COOLDOWN_MAX_MS = 6 * 60 * 60_000;
// Recusa de acesso pausa por pouco tempo: se a chave for corrigida no
// painel, a fonte volta a ser tentada sem esperar horas (o processo
// não reinicia a cada ajuste de variável). Repetir a cada chamada só
// geraria a mesma recusa e somaria latência.
const ACCESS_DENIED_COOLDOWN_MS = 15 * 60_000;
// Modelo fora da lista gratuita: pausa maior, a lista roda devagar.
const MODEL_GONE_COOLDOWN_MS = 30 * 60_000;
// Reserva sem tempo de espera informado: pausa maior para não queimar
// o teto diário dela com tentativas repetidas a cada minuto.
const RESERVE_QUOTA_COOLDOWN_MS = 5 * 60_000;

interface TextSource {
  id: string;
  url: string;
  model: string;
  apiKey: string;
  reserve: boolean;
  extraHeaders?: Record<string, string>;
}

function envKey(...names: string[]): string | undefined {
  for (const name of names) {
    const key = process.env[name]?.trim();
    if (key) return key;
  }
  return undefined;
}

function primaryKey(): string | undefined {
  return envKey('OPENCODE_APIKEY2', 'OPENCODE_API_KEY', 'OPENCODE_ZEN_API_KEY');
}

function reserveKey(): string | undefined {
  return envKey('OPENROUTER_APIKEY', 'OPENROUTER_API_KEY');
}

/** Há alguma chave configurada para a IA de texto? */
export function hasTextAiKey(): boolean {
  return Boolean(primaryKey() || reserveKey());
}

function textAiDeadlineMs(profile: TextAiProfile): number {
  const parsed = Number(process.env.TEXT_AI_TIMEOUT_MS);
  const fromEnv = Number.isFinite(parsed) && parsed >= 1_000 ? Math.floor(parsed) : undefined;
  return fromEnv ?? PROFILE_TIMING[profile].deadlineMs;
}

// Modelos gratuitos com retenção zero da fonte primária, por perfil:
// "rapido" e "resumo" usam o modelo leve primeiro; "equilibrado" inverte
// a ordem. A reserva é a mesma para todos os perfis.
const PRIMARY_MODELS: Record<TextAiProfile, string[]> = {
  rapido: ['deepseek-v4.1-flash-free', 'hy4-flash-free'],
  equilibrado: ['hy4-flash-free', 'deepseek-v4.1-flash-free'],
  resumo: ['deepseek-v4.1-flash-free', 'hy4-flash-free']
};

/**
 * Ritmo por perfil. A segunda fonte primária entra em paralelo
 * (hedge) se a primeira não responder no prazo curto: a cauda lenta
 * de um modelo não segura a resposta. A reserva — que conta cada
 * tentativa na cota — só entra quando as primárias falham ou a espera
 * já passou do orçamento do perfil. Teto de saída menor no perfil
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
  rapido: { maxOutputTokens: 900, primaryAttemptMs: 6_500, hedgeMs: 2_000, reserveAfterMs: 6_000, reserveAttemptMs: 7_000, deadlineMs: 13_000 },
  equilibrado: { maxOutputTokens: 1_400, primaryAttemptMs: 8_000, hedgeMs: 2_500, reserveAfterMs: 7_000, reserveAttemptMs: 8_000, deadlineMs: 15_000 },
  resumo: { maxOutputTokens: 600, primaryAttemptMs: 6_500, hedgeMs: 2_000, reserveAfterMs: 6_000, reserveAttemptMs: 7_000, deadlineMs: 13_000 }
};

function buildSources(profile: TextAiProfile): TextSource[] {
  const sources: TextSource[] = [];

  const primary = primaryKey();
  if (primary) {
    for (const model of PRIMARY_MODELS[profile]) {
      sources.push({
        id: `primary:${model}`,
        url: 'https://opencode.ai/inference/openai/v1/chat/completions',
        model,
        apiKey: primary,
        reserve: false
      });
    }
  }

  const reserve = reserveKey();
  if (reserve) {
    const referer = envKey('PUBLIC_BASE_URL');
    sources.push({
      id: 'reserve:free-router',
      url: 'https://openrouter.ai/api/v1/chat/completions',
      model: 'openrouter/free',
      apiKey: reserve,
      reserve: true,
      extraHeaders: {
        'X-Title': 'Orbit API',
        ...(referer ? { 'HTTP-Referer': referer } : {})
      }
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
  if (typeof content === 'string' && content.trim()) return content.trim();
  if (Array.isArray(content)) {
    const text = content
      .map(part =>
        part && typeof part === 'object' && typeof (part as Record<string, unknown>).text === 'string'
          ? ((part as Record<string, unknown>).text as string)
          : ''
      )
      .join('')
      .trim();
    if (text) return text;
  }
  return undefined;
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
        Authorization: `Bearer ${source.apiKey}`,
        ...source.extraHeaders
      },
      body: JSON.stringify({
        model: source.model,
        messages: [{ role: 'user', content: prompt }],
        max_tokens: maxOutputTokens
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
// direto para a reserva em vez de repetir a falha e queimar cota. O
// motivo da pausa fica guardado: só pausa por limite conta como limite
// no erro final.
type CooldownKind = 'quota' | 'access' | 'gone';
interface Cooldown { until: number; kind: CooldownKind }
const cooldownUntil = new Map<string, Cooldown>();

function cooldownFor(
  failure: SourceFailure,
  source: TextSource
): { ms: number; kind: CooldownKind } | undefined {
  if (failure.status === 429 || failure.status === 402) {
    const fallback = source.reserve ? RESERVE_QUOTA_COOLDOWN_MS : 60_000;
    return { ms: Math.min(failure.retryAfterMs ?? fallback, COOLDOWN_MAX_MS), kind: 'quota' };
  }
  if (failure.status === 401 || failure.status === 403) {
    return {
      ms: Math.min(failure.retryAfterMs ?? ACCESS_DENIED_COOLDOWN_MS, COOLDOWN_MAX_MS),
      kind: 'access'
    };
  }
  if (failure.status === 404 || failure.status === 410) {
    return { ms: MODEL_GONE_COOLDOWN_MS, kind: 'gone' };
  }
  return undefined;
}

interface CacheEntry {
  text: string;
  expiresAt: number;
}
const answerCache = new Map<string, CacheEntry>();
const inFlight = new Map<string, Promise<string>>();

function cacheKey(profile: TextAiProfile, prompt: string): string {
  return createHash('sha256').update(profile).update('\0').update(prompt).digest('hex');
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
  const allSources = buildSources(profile);
  if (allSources.length === 0) {
    throw new DangerError('A IA de texto não está configurada neste servidor.', 503);
  }
  const timing = { ...PROFILE_TIMING[profile] };
  // Ajuste fino sem novo deploy (e prazos curtos em teste).
  const hedgeOverride = Number(process.env.TEXT_AI_HEDGE_MS);
  if (Number.isFinite(hedgeOverride) && hedgeOverride >= 0) timing.hedgeMs = hedgeOverride;
  const reserveOverride = Number(process.env.TEXT_AI_RESERVE_AFTER_MS);
  if (Number.isFinite(reserveOverride) && reserveOverride >= 0) timing.reserveAfterMs = reserveOverride;
  const startedAt = Date.now();
  const deadline = startedAt + textAiDeadlineMs(profile);
  let sawQuotaLimit = false;
  let sawAccessProblem = false;
  let earliestRetryMs: number | undefined;

  const noteQuota = (retryMs: number | undefined) => {
    sawQuotaLimit = true;
    if (retryMs !== undefined) {
      earliestRetryMs = earliestRetryMs === undefined ? retryMs : Math.min(earliestRetryMs, retryMs);
    }
  };

  const available = allSources.filter(source => {
    const cooldown = cooldownUntil.get(source.id);
    if (cooldown && cooldown.until > Date.now()) {
      if (cooldown.kind === 'quota') noteQuota(cooldown.until - Date.now());
      else sawAccessProblem = true;
      return false;
    }
    return true;
  });
  const primaries = available.filter(source => !source.reserve);
  const reserve = available.find(source => source.reserve);

  const controllers = new Map<string, AbortController>();
  const pending = new Map<string, Promise<AttemptOutcome>>();
  const launched = new Set<string>();
  let primariesFailed = 0;

  const launch = (source: TextSource): void => {
    if (launched.has(source.id)) return;
    launched.add(source.id);
    const controller = new AbortController();
    controllers.set(source.id, controller);
    const attemptMs = source.reserve ? timing.reserveAttemptMs : timing.primaryAttemptMs;
    const budgetMs = Math.max(500, Math.min(attemptMs, deadline - Date.now()));
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, budgetMs);
    timer.unref?.();
    const attempt = askSource(source, prompt, controller.signal, timing.maxOutputTokens)
      .then((text): AttemptOutcome => ({ source, text, abortedByUs: false, timedOut: false }))
      .catch((error): AttemptOutcome => ({
        source,
        failure: error instanceof SourceFailure ? error : new SourceFailure(undefined, undefined),
        abortedByUs: controller.signal.aborted && !timedOut,
        timedOut
      }))
      .finally(() => clearTimeout(timer));
    pending.set(source.id, attempt);
  };

  const abortOthers = (winnerId: string): void => {
    for (const [id, controller] of controllers) {
      if (id !== winnerId) controller.abort();
    }
  };

  try {
    if (primaries.length > 0) launch(primaries[0]);
    else if (reserve) launch(reserve);

    while (pending.size > 0) {
      const now = Date.now();
      const elapsed = now - startedAt;
      // Próximo evento programado: hedge da próxima primária, entrada
      // da reserva ou o prazo total — o que vier primeiro.
      const wakeups: number[] = [deadline - now];
      const nextPrimary = primaries.find(source => !launched.has(source.id));
      if (nextPrimary) wakeups.push(Math.max(0, timing.hedgeMs - elapsed));
      if (reserve && !launched.has(reserve.id)) {
        wakeups.push(Math.max(0, timing.reserveAfterMs - elapsed));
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
        const next = primaries.find(source => !launched.has(source.id));
        if (next && elapsedNow >= timing.hedgeMs) launch(next);
        if (reserve && !launched.has(reserve.id) && elapsedNow >= timing.reserveAfterMs) {
          launch(reserve);
        }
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
        if (pause.kind === 'quota') noteQuota(pause.ms);
        else sawAccessProblem = true;
      }
      Logger.warning(
        `Fonte de IA de texto indisponível (HTTP ${failure.status ?? 'rede'}); tentando a próxima.`,
        'IA'
      );

      if (!outcome.source.reserve) {
        primariesFailed += 1;
        // Falha rápida não espera o hedge: a próxima primária entra já.
        const next = primaries.find(source => !launched.has(source.id));
        if (next) launch(next);
        // Reserva entra quando as primárias acabaram (falha ou pausa).
        if (reserve && primariesFailed >= primaries.length) launch(reserve);
      }
    }
  } finally {
    abortOthers('');
  }

  if (sawQuotaLimit) {
    const retrySeconds = Math.max(1, Math.ceil((earliestRetryMs ?? 60_000) / 1_000));
    throw new RateLimitError(
      'O limite gratuito da IA de texto foi atingido. Tente novamente mais tarde.',
      retrySeconds
    );
  }
  if (sawAccessProblem) {
    // Acesso recusado ou modelo fora da lista: não é limite do usuário
    // nem da conta dele. Mensagem simples, sem expor a fonte interna.
    throw new DangerError('A IA de texto está indisponível no momento. Tente novamente mais tarde.', 503);
  }
  throw new DangerError('O serviço de IA está indisponível no momento.', 502);
}

/** Pergunta à IA de texto e devolve só o texto da resposta. */
export async function askTextAi(
  prompt: string,
  profile: TextAiProfile = 'rapido'
): Promise<string> {
  const key = cacheKey(profile, prompt);
  const cached = answerCache.get(key);
  if (cached && cached.expiresAt > Date.now()) { markCacheHit(); return cached.text; }
  if (cached) answerCache.delete(key);

  const pending = inFlight.get(key);
  if (pending) return pending;

  const request = askThroughChain(prompt, profile)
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

/** Limpa cache/pausas entre testes. */
export function resetTextAiStateForTests(): void {
  answerCache.clear();
  inFlight.clear();
  cooldownUntil.clear();
}
