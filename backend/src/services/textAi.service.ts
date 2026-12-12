import { DangerError } from '@errors/index';
import { Logger } from '@utils/logger';
import { readTextWithLimit } from '@utils/responseLimit.util';

// IA de texto pelo serviço de geração já usado para imagens.
//
// O provedor principal de IA exige chave própria; sem ela (ou com a
// chave recusada), os recursos de texto caem para este caminho, para o
// usuário não ficar sem resposta por falta de configuração:
// - com chave registrada do serviço de geração (TEXT_AI_API_KEY ou a
//   mesma IMAGE_GEN_API_KEY), usa o endpoint autenticado compatível com
//   chat, sem limite por IP;
// - sem chave, usa o nível gratuito anônimo do serviço, limitado por IP
//   de saída. Ao atingir o limite, a resposta é um erro honesto com o
//   motivo, nunca texto inventado.
//
// A chave é lida do ambiente a cada chamada e nunca aparece em log ou
// resposta. Nenhum nome de serviço interno vai para o usuário.
const ANONYMOUS_TEXT_API_BASE = 'https://text.pollinations.ai';
const AUTHENTICATED_TEXT_API_BASE = 'https://gen.pollinations.ai';
const TEXT_MODEL = 'openai-fast';
const MAX_RESPONSE_BYTES = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 60_000;

/** Há chave registrada configurada para a IA de texto autenticada? */
export function hasTextAiKey(): boolean {
  return textAiApiKey() !== undefined;
}

function textAiApiKey(): string | undefined {
  const key = process.env.TEXT_AI_API_KEY?.trim() || process.env.IMAGE_GEN_API_KEY?.trim();
  return key ? key : undefined;
}

function textAiTimeoutMs(): number {
  const parsed = Number(process.env.TEXT_AI_TIMEOUT_MS);
  return Number.isFinite(parsed) && parsed >= 1_000 ? Math.floor(parsed) : DEFAULT_TIMEOUT_MS;
}

function extractChatContent(data: unknown): string | undefined {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return undefined;
  const choices = (data as Record<string, unknown>).choices;
  if (!Array.isArray(choices) || choices.length === 0) return undefined;
  const message = (choices[0] as Record<string, unknown> | null)?.message;
  if (!message || typeof message !== 'object') return undefined;
  const content = (message as Record<string, unknown>).content;
  return typeof content === 'string' && content.trim() ? content.trim() : undefined;
}

async function askAuthenticated(prompt: string, apiKey: string): Promise<string> {
  const response = await fetch(`${AUTHENTICATED_TEXT_API_BASE}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Authorization: `Bearer ${apiKey}`
    },
    body: JSON.stringify({
      model: TEXT_MODEL,
      messages: [{ role: 'user', content: prompt }]
    }),
    signal: AbortSignal.timeout(textAiTimeoutMs())
  });

  const raw = await readTextWithLimit(response, MAX_RESPONSE_BYTES).catch(() => '');
  if (!response.ok) {
    Logger.warning(`IA de texto autenticada recusou a chamada (HTTP ${response.status}).`, 'IA');
    throw new DangerError('O serviço de IA não aceitou a autenticação configurada.', 502);
  }

  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    data = null;
  }
  const text = extractChatContent(data);
  if (!text) throw new DangerError('O serviço de IA não retornou uma resposta em texto.', 502);
  return text;
}

async function askAnonymous(prompt: string): Promise<string> {
  // POST compatível com chat: o prompt vai no corpo, não na URL
  // (prompts longos de resumo estouravam a URL e voltavam 404).
  const response = await fetch(`${ANONYMOUS_TEXT_API_BASE}/openai`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      model: TEXT_MODEL,
      messages: [{ role: 'user', content: prompt }]
    }),
    signal: AbortSignal.timeout(textAiTimeoutMs())
  });

  const raw = await readTextWithLimit(response, MAX_RESPONSE_BYTES).catch(() => '');
  if (response.status === 402 || response.status === 429) {
    Logger.warning(`Limite gratuito da IA de texto atingido (HTTP ${response.status}). Configure uma chave registrada para uso sem esse limite.`, 'IA');
    throw new DangerError('O limite gratuito da IA de texto foi atingido. Tente novamente mais tarde.', 502);
  }
  if (!response.ok) {
    Logger.warning(`IA de texto gratuita falhou (HTTP ${response.status}).`, 'IA');
    throw new DangerError('O serviço de IA está indisponível no momento.', 502);
  }

  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    data = null;
  }
  const text = extractChatContent(data) ?? (data === null ? raw.trim() : '');
  if (!text) throw new DangerError('O serviço de IA não retornou uma resposta em texto.', 502);
  return text;
}

/** Pergunta à IA de texto alternativa e devolve só o texto da resposta. */
export async function askTextAi(prompt: string): Promise<string> {
  const apiKey = textAiApiKey();
  try {
    return apiKey ? await askAuthenticated(prompt, apiKey) : await askAnonymous(prompt);
  } catch (error) {
    if (error instanceof DangerError) throw error;
    const name = error instanceof Error ? error.name : 'erro';
    Logger.warning(`Falha de rede na IA de texto (${name}).`, 'IA');
    throw new DangerError('O serviço de IA está indisponível no momento.', 502);
  }
}
