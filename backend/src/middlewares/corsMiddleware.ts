import {
  isAllowedOriginForRequest,
  isCorsHeaderAllowed,
  isCorsMethodAllowed,
  normalizeOrigin
} from '@utils/cors.util';

const ALLOWED_METHODS = 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS';
const ALLOWED_HEADERS = 'Accept, Content-Type, Range, X-Apikey, X-Api-Key, X-CSRF-Token';
const EXPOSED_HEADERS = 'Accept-Ranges, Content-Disposition, Content-Length, Content-Range';

function corsHeaders(origin: string): Headers {
  const headers = new Headers({
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Expose-Headers': EXPOSED_HEADERS,
    'Vary': 'Origin'
  });
  return headers;
}

/**
 * CORS controla apenas o que o navegador pode ler entre origens; não é
 * autenticação. Requisições reais (não-OPTIONS) nunca são recusadas só
 * pelo Origin: quem decide o acesso é a autenticação da rota (chave de
 * API no cabeçalho, ou sessão com validação de origem + CSRF nas
 * escritas). Recusar POSTs pelo Origin quebrava todos os recursos de
 * escrita chamados pelo navegador (que sempre envia Origin em POST,
 * mesmo na mesma origem) quando a lista de origens do ambiente estava
 * vazia ou divergia do domínio público, sem ganho de segurança.
 *
 * O preflight (OPTIONS) continua restrito às origens permitidas: é ele
 * que impede um site de terceiros de ler respostas com credenciais ou
 * com cabeçalhos personalizados no navegador da vítima.
 */
export function handleCorsRequest(req: Request): Response | null {
  if (req.method.toUpperCase() !== 'OPTIONS') return null;

  const origin = req.headers.get('origin');
  if (!origin || !isAllowedOriginForRequest(req, origin)) {
    return Response.json(
      { success: false, message: 'Acesso não permitido a partir desta origem.' },
      { status: 403, headers: { Vary: 'Origin' } }
    );
  }

  const requestedMethod = req.headers.get('access-control-request-method') || '';
  if (!isCorsMethodAllowed(requestedMethod)) {
    return Response.json(
      { success: false, message: 'Método não permitido.' },
      { status: 403, headers: { Vary: 'Origin' } }
    );
  }

  const requestedHeaders = (req.headers.get('access-control-request-headers') || '')
    .split(',')
    .map(header => header.trim())
    .filter(Boolean);
  if (requestedHeaders.some(header => !isCorsHeaderAllowed(header))) {
    return Response.json(
      { success: false, message: 'Acesso não permitido.' },
      { status: 403, headers: { Vary: 'Origin' } }
    );
  }

  const headers = corsHeaders(normalizeOrigin(origin)!);
  headers.set('Access-Control-Allow-Methods', ALLOWED_METHODS);
  headers.set('Access-Control-Allow-Headers', ALLOWED_HEADERS);
  headers.set('Access-Control-Max-Age', '600');
  return new Response(null, { status: 204, headers });
}

export function applyCorsHeaders(req: Request, response: Response): Response {
  const origin = req.headers.get('origin');
  if (!origin || !isAllowedOriginForRequest(req, origin)) return response;

  const headers = new Headers(response.headers);
  corsHeaders(normalizeOrigin(origin)!).forEach((value, name) => {
    if (name.toLowerCase() === 'vary') return;
    headers.set(name, value);
  });
  const vary = headers.get('Vary');
  const varyValues = vary?.split(',').map(value => value.trim().toLowerCase()) ?? [];
  if (!varyValues.includes('origin')) headers.set('Vary', vary ? `${vary}, Origin` : 'Origin');

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}
