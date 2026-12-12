import { createHash } from 'node:crypto';
import { DangerError } from '@errors/index';
import { Logger } from '@utils/logger';
import { readTextWithLimit } from '@utils/responseLimit.util';

// IA de texto (chat GPT/Gemini/Groq e apoio ao resumo).
//
// Não existe fonte gratuita de chat verdadeiramente sem limite que caiba
// neste servidor: toda fonte externa gratuita tem teto (por IP, por hora
// ou por dia) e um modelo local com qualidade em português não cabe na
// memória/CPU de produção. A estratégia, então, é uma cadeia de fontes
// gratuitas independentes: o teto de uma não derruba o recurso, porque a
// próxima assume. Ordem:
// 1. chaves gratuitas registradas opcionais (a do modelo pedido primeiro);
// 2. fontes anônimas gratuitas documentadas, da maior cota para a menor.
//    A principal permite 200 requisições/hora por IP de saída; as demais
//    têm tetos bem menores por IP/modelo e por dia, por isso são reserva.
//
// Proteções para não queimar cota nem travar o usuário:
// - cache curto em memória e deduplicação de pedidos idênticos simultâneos;
// - fonte que responde limite/autenticação entra em pausa (respeitando o
//   tempo de espera informado, com teto) e é pulada nas próximas chamadas;
// - prazo total por chamada, repartido entre as fontes;
// - se todas falharem, erro honesto e rápido — nunca texto inventado.
//
// Chaves são lidas do ambiente a cada chamada e nunca vão para log ou
// resposta. Nenhum nome de serviço interno vai para o usuário.
export type TextAiFlavor = 'gpt' | 'gemini' | 'groq' | 'generic';

const MAX_RESPONSE_BYTES = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_OUTPUT_TOKENS = 2_000;
const CACHE_TTL_MS = 5 * 60_000;
const CACHE_MAX_ENTRIES = 200;
const COOLDOWN_MAX_MS = 60 * 60_000;

interface TextSource {
  id: string;
  url: string;
  model: string;
  apiKey?: string;
  /** Teto de tempo desta fonte dentro do prazo total. */
  attemptTimeoutMs: number;
  /** Aceita resposta em texto puro além do formato de chat. */
  plainTextOk?: boolean;
  /** Fonte que entende o campo de exclusão de raciocínio. */
  excludeReasoning?: boolean;
  /** Par de fontes gratuitas disputadas com hedge (ver askThroughChain). */
  hedgeGroup?: string;
}

function envKey(name: string): string | undefined {
  const key = process.env[name]?.trim();
  return key ? key : undefined;
}

function generationKey(): string | undefined {
  return envKey('TEXT_AI_API_KEY') || envKey('IMAGE_GEN_API_KEY');
}

/** Há alguma chave registrada configurada para a IA de texto? */
export function hasTextAiKey(): boolean {
  return Boolean(
    generationKey() || envKey('GEMINI_API_KEY') || envKey('GROQ_API_KEY')
  );
}

function textAiTimeoutMs(): number {
  const parsed = Number(process.env.TEXT_AI_TIMEOUT_MS);
  return Number.isFinite(parsed) && parsed >= 1_000 ? Math.floor(parsed) : DEFAULT_TIMEOUT_MS;
}

// Modelo de reserva por recurso: variar o modelo espalha o teto por
// modelo da fonte anônima secundária entre os três recursos.
const FALLBACK_MODEL_BY_FLAVOR: Record<TextAiFlavor, string> = {
  gpt: 'gpt-oss-20b',
  gemini: 'Mistral-Small-3.2-24B-Instruct-2506',
  groq: 'Meta-Llama-3_3-70B-Instruct',
  generic: 'Qwen3.5-9B'
};

function buildSources(flavor: TextAiFlavor): TextSource[] {
  const keyed: TextSource[] = [];
  const geminiKey = envKey('GEMINI_API_KEY');
  if (geminiKey) {
    keyed.push({
      id: 'gemini-key',
      url: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
      model: envKey('GEMINI_MODEL') || 'gemini-2.5-flash-lite',
      apiKey: geminiKey,
      attemptTimeoutMs: 30_000
    });
  }
  const groqKey = envKey('GROQ_API_KEY');
  if (groqKey) {
    keyed.push({
      id: 'groq-key',
      url: 'https://api.groq.com/openai/v1/chat/completions',
      model: envKey('GROQ_MODEL') || 'openai/gpt-oss-20b',
      apiKey: groqKey,
      attemptTimeoutMs: 30_000
    });
  }
  const genKey = generationKey();
  if (genKey) {
    keyed.push({
      id: 'generation-key',
      url: 'https://gen.pollinations.ai/v1/chat/completions',
      model: 'openai-fast',
      apiKey: genKey,
      attemptTimeoutMs: 30_000
    });
  }
  // A chave do modelo pedido vai primeiro; as outras são reserva.
  const preferredId = flavor === 'gemini' ? 'gemini-key' : flavor === 'groq' ? 'groq-key' : undefined;
  keyed.sort((a, b) => Number(b.id === preferredId) - Number(a.id === preferredId));

  const anonymous: TextSource[] = [
    {
      // Roteador gratuito anônimo: escolhe um modelo gratuito atual e
      // sobrevive à rotação da lista de modelos. Teto documentado de
      // 200 requisições/hora por IP de saída.
      id: 'free-router',
      url: 'https://ai-gateway.kilo.ai/api/v1/chat/completions',
      model: 'kilo-auto/free',
      attemptTimeoutMs: 20_000,
      excludeReasoning: true,
      hedgeGroup: 'free-router'
    },
    {
      id: 'free-router-model',
      url: 'https://ai-gateway.kilo.ai/api/v1/chat/completions',
      model: 'nvidia/nemotron-3.5-lightning:free',
      attemptTimeoutMs: 20_000,
      excludeReasoning: true,
      hedgeGroup: 'free-router'
    },
    {
      // Teto documentado de 2 requisições/minuto por IP e por modelo.
      id: 'free-anonymous-eu',
      url: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions',
      model: FALLBACK_MODEL_BY_FLAVOR[flavor],
      attemptTimeoutMs: 20_000
    },
    {
      // Nível anônimo do serviço de geração: 1 resposta a cada 45s e
      // até 100/dia por IP de saída; além disso responde HTTP 402.
      id: 'free-anonymous-generation',
      url: 'https://text.pollinations.ai/openai',
      model: 'openai-fast',
      attemptTimeoutMs: 20_000,
      plainTextOk: true
    }
  ];

  return [...keyed, ...anonymous];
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
  try {
    const data = JSON.parse(raw) as Record<string, unknown>;
    const error = data?.error as Record<string, unknown> | undefined;
    const seconds = Number(error?.retry_after ?? data?.retry_after);
    if (Number.isFinite(seconds) && seconds > 0) return seconds * 1_000;
  } catch {
    // corpo não é JSON: sem tempo de espera informado
  }
  return undefined;
}

async function askSource(
  source: TextSource,
  prompt: string,
  timeoutMs: number,
  cancelSignal?: AbortSignal
): Promise<string> {
  let response: Response;
  try {
    response = await fetch(source.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...(source.apiKey ? { Authorization: `Bearer ${source.apiKey}` } : {})
      },
      body: JSON.stringify({
        model: source.model,
        messages: [{ role: 'user', content: prompt }],
        max_tokens: MAX_OUTPUT_TOKENS,
        ...(source.excludeReasoning ? { reasoning: { exclude: true } } : {})
      }),
      signal: cancelSignal
        ? AbortSignal.any([AbortSignal.timeout(timeoutMs), cancelSignal])
        : AbortSignal.timeout(timeoutMs)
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
  const text = extractChatContent(data) ?? (source.plainTextOk && data === null ? raw.trim() : '');
  if (!text) throw new SourceFailure(response.status, undefined);
  return text;
}

// Pausa por fonte após limite/autenticação recusada, para as próximas
// chamadas pularem direto para a reserva em vez de repetir a falha.
const cooldownUntil = new Map<string, number>();

function cooldownMsFor(failure: SourceFailure): number | undefined {
  if (failure.status === 429) return Math.min(failure.retryAfterMs ?? 60_000, COOLDOWN_MAX_MS);
  if (failure.status === 402) return Math.min(failure.retryAfterMs ?? 5 * 60_000, COOLDOWN_MAX_MS);
  if (failure.status === 401 || failure.status === 403) return 5 * 60_000;
  return undefined;
}

interface CacheEntry {
  text: string;
  expiresAt: number;
}
const answerCache = new Map<string, CacheEntry>();
const inFlight = new Map<string, Promise<string>>();

function cacheKey(flavor: TextAiFlavor, prompt: string): string {
  return createHash('sha256').update(flavor).update('\0').update(prompt).digest('hex');
}

function hedgeDelayMs(): number {
  const parsed = Number(process.env.TEXT_AI_HEDGE_MS);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : 8_000;
}

interface ChainState {
  sawQuotaLimit: boolean;
  attempted: number;
}

function noteFailure(source: TextSource, error: unknown, state: ChainState): void {
  const failure = error instanceof SourceFailure ? error : new SourceFailure(undefined, undefined);
  if (failure.status === 402 || failure.status === 429) state.sawQuotaLimit = true;
  const pause = cooldownMsFor(failure);
  if (pause) cooldownUntil.set(source.id, Date.now() + pause);
  Logger.warning(
    `Fonte de IA de texto indisponível (HTTP ${failure.status ?? 'rede'}); tentando a próxima.`,
    'IA'
  );
}

async function askThroughChain(prompt: string, flavor: TextAiFlavor): Promise<string> {
  const deadline = Date.now() + textAiTimeoutMs();
  const state: ChainState = { sawQuotaLimit: false, attempted: 0 };
  const sources = buildSources(flavor).filter(source => {
    if ((cooldownUntil.get(source.id) ?? 0) > Date.now()) {
      // Fonte em pausa por limite conta para a mensagem final honesta.
      state.sawQuotaLimit = true;
      return false;
    }
    return true;
  });

  for (let i = 0; i < sources.length; i += 1) {
    const source = sources[i];
    const remaining = deadline - Date.now();
    if (remaining < 3_000) break;

    const partner = sources[i + 1];
    if (source.hedgeGroup && partner?.hedgeGroup === source.hedgeGroup) {
      // Hedge: a segunda fonte só entra se a primeira demorar além do
      // atraso (ou falhar), e vence a que responder primeiro. Isso corta
      // a cauda de latência da capacidade gratuita compartilhada sem
      // dobrar o consumo de cota no caminho rápido.
      i += 1;
      state.attempted += 1;
      const cancelA = new AbortController();
      const cancelB = new AbortController();
      const attemptA = askSource(
        source, prompt, Math.min(source.attemptTimeoutMs, remaining), cancelA.signal
      ).then(
        text => ({ ok: true as const, text, source }),
        error => ({ ok: false as const, error, source })
      );
      const hedgeTimer = new Promise<'hedge'>(resolve =>
        setTimeout(() => resolve('hedge'), Math.min(hedgeDelayMs(), Math.max(0, remaining - 3_000)))
      );
      const first = await Promise.race([attemptA, hedgeTimer]);
      if (first !== 'hedge' && first.ok) {
        cooldownUntil.delete(source.id);
        return first.text;
      }
      if (first !== 'hedge' && !first.ok) noteFailure(source, first.error, state);

      const remainingB = deadline - Date.now();
      if (remainingB < 3_000) {
        cancelA.abort();
        break;
      }
      state.attempted += 1;
      const attemptB = askSource(
        partner, prompt, Math.min(partner.attemptTimeoutMs, remainingB), cancelB.signal
      ).then(
        text => ({ ok: true as const, text, source: partner }),
        error => ({ ok: false as const, error, source: partner })
      );
      const pending = first === 'hedge' ? [attemptA, attemptB] : [attemptB];
      while (pending.length > 0) {
        const settled = await Promise.race(
          pending.map((promise, index) => promise.then(result => ({ result, index })))
        );
        pending.splice(settled.index, 1);
        if (settled.result.ok) {
          cooldownUntil.delete(settled.result.source.id);
          cancelA.abort();
          cancelB.abort();
          return settled.result.text;
        }
        noteFailure(settled.result.source, settled.result.error, state);
      }
      continue;
    }

    state.attempted += 1;
    try {
      const text = await askSource(source, prompt, Math.min(source.attemptTimeoutMs, remaining));
      cooldownUntil.delete(source.id);
      return text;
    } catch (error) {
      noteFailure(source, error, state);
    }
  }

  if (state.attempted === 0 && state.sawQuotaLimit) {
    Logger.warning('Todas as fontes gratuitas de IA de texto estão no limite; resposta rápida de limite.', 'IA');
  }
  if (state.sawQuotaLimit) {
    throw new DangerError('O limite gratuito da IA de texto foi atingido. Tente novamente mais tarde.', 502);
  }
  throw new DangerError('O serviço de IA está indisponível no momento.', 502);
}

/** Pergunta à IA de texto e devolve só o texto da resposta. */
export async function askTextAi(prompt: string, flavor: TextAiFlavor = 'generic'): Promise<string> {
  const key = cacheKey(flavor, prompt);
  const cached = answerCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.text;
  if (cached) answerCache.delete(key);

  const pending = inFlight.get(key);
  if (pending) return pending;

  const request = askThroughChain(prompt, flavor)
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
