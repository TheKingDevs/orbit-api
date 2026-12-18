import { AppError, InvalidParameterError } from '@errors/index';
import { Logger } from '@utils/logger';

/**
 * Detalhes internos que nunca vão para o usuário: nome de serviço ou
 * ferramenta interna, configuração e autenticação de provedor. Fora
 * isso, a mensagem do erro já é escrita para o usuário (o que
 * aconteceu e o que fazer) e é entregue como está — trocar toda
 * falha 5xx por um texto genérico escondia a causa real (tempo
 * limite, mídia indisponível, vídeo não encontrado) atrás do mesmo
 * "erro temporário", sem o usuário saber se adianta tentar de novo.
 */
const INTERNAL_DETAIL_PATTERN =
  /devworld|tikwm|cobalt|yt-?dlp|gallery-?dl|ffmpeg|ffprobe|tesseract|whisper|python|provedor|extrator|espelho|fallback|csrf|multipart|content-type|limite gratuito|servi[çc]o externo|deste servidor|checkout|autentica[çc][ãa]o configurada|api[ _-]?key\s*[:=]|stack trace|ECONN|ENOTFOUND|ETIMEDOUT|fetch failed|HTTP \d{3}|\/(?:home|tmp|var|opt|usr)\//i;

// Nome de variável de ambiente é sempre em maiúsculas (ex.: uma chave
// de configuração): o padrão é sensível a maiúsculas de propósito,
// para não mascarar parâmetro público em snake_case minúsculo
// (play_audio, negative_prompt) citado numa mensagem de validação.
// Atribuição a nome com cara de segredo mascara em qualquer caixa.
const ENV_VAR_PATTERN = /\b[A-Z][A-Z0-9]{1,}(?:_[A-Z0-9]+)+\b/;
const SECRET_ASSIGNMENT_PATTERN =
  /\b[\w-]*(?:key|token|secret|password|senha|credential)[\w-]*\s*[:=]/i;

/** Detalhes de validação também passam pelo mesmo filtro da mensagem. */
function sanitizeDetails(details: unknown): unknown {
  if (typeof details === 'string') return sanitizeErrorMessage(details).slice(0, 500);
  if (Array.isArray(details)) return details.slice(0, 20).map(sanitizeDetails);
  if (details && typeof details === 'object') {
    return Object.fromEntries(
      Object.entries(details as Record<string, unknown>)
        .slice(0, 20)
        .map(([key, value]) => [key, sanitizeDetails(value)])
    );
  }
  return details;
}

function sanitizeErrorMessage(message: string): string {
  if (!message) return 'Ocorreu uma falha no serviço.';
  if (INTERNAL_DETAIL_PATTERN.test(message) || ENV_VAR_PATTERN.test(message) || SECRET_ASSIGNMENT_PATTERN.test(message)) {
    return 'Ocorreu uma falha no serviço. Tente novamente mais tarde.';
  }
  return message;
}

function publicErrorMessage(error: AppError): string {
  if (error.statusCode >= 500) {
    const message = sanitizeErrorMessage(error.message);
    // Mensagem específica e segura passa; só o que é interno ou
    // vazio cai para o texto genérico.
    if (message !== error.message || !message.trim()) {
      return 'Ocorreu um erro temporário no serviço. Tente novamente mais tarde.';
    }
    return message;
  }
  return sanitizeErrorMessage(error.message);
}

export function handleRouteError(error: unknown, path: string = ''): Response {
  const noStorePath = path.startsWith('/api/') || path.startsWith('/storage/');
  const baseHeaders: Record<string, string> = noStorePath ? { 'Cache-Control': 'no-store' } : {};

  if (error instanceof InvalidParameterError) {
    Logger.warning(`Parâmetros inválidos em ${path}: ${error.message}`, 'InvalidParameterError');
    return Response.json(
      {
        success: false,
        message: sanitizeErrorMessage(error.message),
        details: sanitizeDetails(error.details)
      },
      { status: error.statusCode, headers: baseHeaders }
    );
  }

  if (error instanceof AppError) {
    if (error.statusCode !== 429) {
      Logger.warning(`Erro ${error.statusCode}, Página "${path}" - ${error.message}`, error.errorType);
    }
    const headers: Record<string, string> = { ...baseHeaders };
    if (error.statusCode === 429 && 'retryAfterSeconds' in error) {
      headers['Retry-After'] = String(error.retryAfterSeconds);
    }
    // Sem nome de classe interna na resposta. Só a suspensão tem
    // código estável, que a interface usa para mostrar o aviso.
    const code = error.errorType === 'AccountSuspended' || error.errorType === 'PermanentSuspension'
      ? error.errorType
      : undefined;
    return Response.json(
      {
        success: false,
        ...(code ? { code } : {}),
        message: publicErrorMessage(error)
      },
      { status: error.statusCode, headers }
    );
  }

  Logger.error(`Erro interno em ${path}: ${String(error)}`, 'DangerError');
  return Response.json(
    {
      success: false,
      message: 'Erro interno inesperado no servidor.'
    },
    { status: 500, headers: baseHeaders }
  );
}
