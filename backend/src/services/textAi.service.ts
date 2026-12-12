import { createHash } from 'node:crypto';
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
// - recusa de acesso (401/403) pausa a fonte por mais tempo: repetir a
//   mesma chamada só geraria a mesma recusa;
// - prazo total por chamada, repartido entre as fontes;
// - se todas falharem, erro honesto (limite com tempo de espera real,
//   indisponibilidade ou falta de configuração) — nunca texto inventado.
//
// Chaves são lidas do ambiente a cada chamada e nunca vão para log ou
// resposta. Nenhum nome de serviço interno vai para o usuário.
export type TextAiProfile = 'rapido' | 'equilibrado' | 'resumo';

const MAX_RESPONSE_BYTES = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_OUTPUT_TOKENS = 2_000;
const CACHE_TTL_MS = 5 * 60_000;
const CACHE_MAX_ENTRIES = 200;
const COOLDOWN_MAX_MS = 6 * 60 * 60_000;
const ACCESS_DENIED_COOLDOWN_MS = 6 * 60 * 60_000;

interface TextSource {
  id: string;
  url: string;
  model: string;
  apiKey: string;
  attemptTimeoutMs: number;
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

function textAiTimeoutMs(): number {
  const parsed = Number(process.env.TEXT_AI_TIMEOUT_MS);
  return Number.isFinite(parsed) && parsed >= 1_000 ? Math.floor(parsed) : DEFAULT_TIMEOUT_MS;
}

// Modelos gratuitos com retenção zero da fonte primária, por perfil:
// "rapido" e "resumo" usam o modelo leve primeiro; "equilibrado" inverte
// a ordem. A reserva é a mesma para todos os perfis.
const PRIMARY_MODELS: Record<TextAiProfile, string[]> = {
  rapido: ['deepseek-v4.1-flash-free', 'hy4-flash-free'],
  equilibrado: ['hy4-flash-free', 'deepseek-v4.1-flash-free'],
  resumo: ['deepseek-v4.1-flash-free', 'hy4-flash-free']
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
        attemptTimeoutMs: 25_000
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
      attemptTimeoutMs: 30_000,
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
  timeoutMs: number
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
        max_tokens: MAX_OUTPUT_TOKENS
      }),
      signal: AbortSignal.timeout(timeoutMs)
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
// direto para a reserva em vez de repetir a falha e queimar cota.
const cooldownUntil = new Map<string, number>();

function cooldownMsFor(failure: SourceFailure): number | undefined {
  if (failure.status === 429 || failure.status === 402) {
    return Math.min(failure.retryAfterMs ?? 60_000, COOLDOWN_MAX_MS);
  }
  if (failure.status === 401 || failure.status === 403) {
    return Math.min(failure.retryAfterMs ?? ACCESS_DENIED_COOLDOWN_MS, COOLDOWN_MAX_MS);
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

async function askThroughChain(prompt: string, profile: TextAiProfile): Promise<string> {
  const allSources = buildSources(profile);
  if (allSources.length === 0) {
    throw new DangerError('A IA de texto não está configurada neste servidor.', 503);
  }

  const deadline = Date.now() + textAiTimeoutMs();
  let sawQuotaLimit = false;
  let earliestRetryMs: number | undefined;

  const noteQuota = (retryMs: number | undefined) => {
    sawQuotaLimit = true;
    if (retryMs !== undefined) {
      earliestRetryMs = earliestRetryMs === undefined ? retryMs : Math.min(earliestRetryMs, retryMs);
    }
  };

  const sources = allSources.filter(source => {
    const until = cooldownUntil.get(source.id) ?? 0;
    if (until > Date.now()) {
      noteQuota(until - Date.now());
      return false;
    }
    return true;
  });

  for (const source of sources) {
    const remaining = deadline - Date.now();
    if (remaining < 3_000) break;
    try {
      const text = await askSource(source, prompt, Math.min(source.attemptTimeoutMs, remaining));
      cooldownUntil.delete(source.id);
      return text;
    } catch (error) {
      const failure = error instanceof SourceFailure ? error : new SourceFailure(undefined, undefined);
      const pause = cooldownMsFor(failure);
      if (pause) cooldownUntil.set(source.id, Date.now() + pause);
      if (failure.status === 429 || failure.status === 402) noteQuota(pause);
      Logger.warning(
        `Fonte de IA de texto indisponível (HTTP ${failure.status ?? 'rede'}); tentando a próxima.`,
        'IA'
      );
    }
  }

  if (sawQuotaLimit) {
    const retrySeconds = Math.max(1, Math.ceil((earliestRetryMs ?? 60_000) / 1_000));
    throw new RateLimitError(
      'O limite gratuito da IA de texto foi atingido. Tente novamente mais tarde.',
      retrySeconds
    );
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
  if (cached && cached.expiresAt > Date.now()) return cached.text;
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
