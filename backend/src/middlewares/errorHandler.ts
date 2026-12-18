import { AppError, InvalidParameterError } from '@errors/index';
import { Logger } from '@utils/logger';
import {
  GENERIC_PUBLIC_ERROR_MESSAGE,
  hasInternalDetail
} from '@utils/publicErrorMessage.util';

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
  if (hasInternalDetail(message)) {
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
      return GENERIC_PUBLIC_ERROR_MESSAGE;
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
