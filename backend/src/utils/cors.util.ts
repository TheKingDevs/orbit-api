const ALLOWED_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const ALLOWED_HEADERS = new Set([
  'accept',
  'content-type',
  'range',
  'x-apikey',
  'x-api-key',
  'x-csrf-token'
]);

export function normalizeOrigin(value: string | null | undefined): string | null {
  if (!value) return null;

  try {
    const parsed = new URL(value.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.pathname !== '/' || parsed.search || parsed.hash || parsed.username || parsed.password) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Origens web configuradas no ambiente. Além de CORS_ORIGIN, as URLs
 * públicas da própria aplicação (frontend e base pública) são origens
 * legítimas por definição: em produção o navegador chama a API pelo
 * domínio do frontend, que encaminha a requisição ao backend mantendo o
 * cabeçalho Origin desse domínio.
 */
export function getConfiguredCorsOrigins(): Set<string> {
  const configuredOrigins = (process.env.CORS_ORIGIN || '').split(',');
  const applicationOrigins = [
    process.env.FRONTEND_URL,
    process.env.PUBLIC_BASE_URL,
    process.env.BACKEND_URL
  ];

  return new Set(
    [...configuredOrigins, ...applicationOrigins]
      .map(origin => normalizeOrigin(origin))
      .filter((origin): origin is string => Boolean(origin))
  );
}

function hostOf(origin: string): string | null {
  try {
    return new URL(origin).host.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Uma requisição é "da mesma origem" quando o Origin aponta para o mesmo
 * host que recebeu a requisição. Atrás do proxy de produção, o host
 * público original chega em x-forwarded-host; esse cabeçalho só é
 * confiável atrás de proxy conhecido (mesmo critério de cookies/IP),
 * nunca de um cliente direto. Escritas por sessão continuam exigindo o
 * token CSRF, que é a barreira principal contra requisições forjadas.
 */
export function isSameOriginRequest(req: Request, origin: string): boolean {
  const originHost = hostOf(origin);
  if (!originHost) return false;

  const requestHost = req.headers.get('host')?.trim().toLowerCase();
  if (requestHost && requestHost === originHost) return true;

  if (process.env.RENDER === 'true') {
    const forwardedHost = req.headers.get('x-forwarded-host')?.split(',')[0]?.trim().toLowerCase();
    if (forwardedHost && forwardedHost === originHost) return true;
  }

  return false;
}

/**
 * Decide se o Origin de uma requisição pode receber respostas CORS com
 * credenciais e passar na validação de origem das escritas por sessão:
 * origem configurada no ambiente ou a própria origem da requisição.
 */
export function isAllowedOriginForRequest(req: Request, origin: string | null): origin is string {
  const normalized = normalizeOrigin(origin);
  if (!normalized) return false;
  if (getConfiguredCorsOrigins().has(normalized)) return true;
  return isSameOriginRequest(req, normalized);
}

export function isCorsMethodAllowed(method: string): boolean {
  return ALLOWED_METHODS.has(method.toUpperCase());
}

export function isCorsHeaderAllowed(header: string): boolean {
  return ALLOWED_HEADERS.has(header.toLowerCase());
}
