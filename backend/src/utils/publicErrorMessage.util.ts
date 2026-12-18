/**
 * Mensagem de erro segura para o usuário, numa regra só para a
 * resposta HTTP e para o erro gravado no trabalho: detalhe interno
 * (nome de serviço ou ferramenta interna, configuração, autenticação
 * de provedor, caminho de arquivo) vira texto genérico; a causa real
 * escrita para o usuário passa como está.
 *
 * "Deste servidor" NÃO é detalhe interno: é a causa honesta quando a
 * origem recusa pedidos a partir daqui, e mascará-la trocava a
 * explicação pelo genérico "erro temporário" no síncrono e no
 * trabalho, sem o usuário saber o que aconteceu.
 */
const INTERNAL_DETAIL_PATTERN =
  /devworld|tikwm|cobalt|yt-?dlp|gallery-?dl|ffmpeg|ffprobe|tesseract|whisper|python|provedor|extrator|espelho|fallback|csrf|multipart|content-type|limite gratuito|servi[çc]o externo|checkout|autentica[çc][ãa]o configurada|api[ _-]?key\s*[:=]|stack trace|ECONN|ENOTFOUND|ETIMEDOUT|fetch failed|HTTP \d{3}|\/(?:home|tmp|var|opt|usr)\//i;

// Nome de variável de ambiente é sempre em maiúsculas (ex.: uma chave
// de configuração): o padrão é sensível a maiúsculas de propósito,
// para não mascarar parâmetro público em snake_case minúsculo
// (play_audio, negative_prompt) citado numa mensagem de validação.
// Atribuição a nome com cara de segredo mascara em qualquer caixa.
const ENV_VAR_PATTERN = /\b[A-Z][A-Z0-9]{1,}(?:_[A-Z0-9]+)+\b/;
const SECRET_ASSIGNMENT_PATTERN =
  /\b[\w-]*(?:key|token|secret|password|senha|credential)[\w-]*\s*[:=]/i;

export const GENERIC_PUBLIC_ERROR_MESSAGE =
  'Ocorreu um erro temporário no serviço. Tente novamente mais tarde.';

/** Verdadeiro quando a mensagem carrega detalhe interno. */
export function hasInternalDetail(message: string): boolean {
  return INTERNAL_DETAIL_PATTERN.test(message)
    || ENV_VAR_PATTERN.test(message)
    || SECRET_ASSIGNMENT_PATTERN.test(message);
}

/** Mensagem pronta para o usuário: a causa real, ou o genérico. */
export function sanitizePublicErrorMessage(message: string): string {
  if (!message?.trim()) return 'Ocorreu uma falha no serviço.';
  if (hasInternalDetail(message)) return GENERIC_PUBLIC_ERROR_MESSAGE;
  return message;
}
