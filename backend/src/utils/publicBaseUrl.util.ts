import { normalizeBaseUrl } from '@utils/url.util';

function toOrigin(value: string | null | undefined): string | null {
  const normalized = normalizeBaseUrl(value);

  if (!normalized) return null;

  try {
    const parsed = new URL(normalized);

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;

    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Resolve a origem pública usada em links de download (/storage/).
 *
 * O arquivo é servido pelo backend, então o link aponta para o
 * caminho direto dele — nunca para o domínio do site, cujo
 * encaminhamento impõe teto de tempo curto e desafio anti-bot
 * intermitente e fazia o download falhar mesmo com o arquivo pronto.
 * Ordem:
 * 1. BACKEND_URL configurada (endereço público do próprio backend);
 * 2. PUBLIC_BASE_URL, quando ela não é o domínio do site
 *    (FRONTEND_URL) — em produção as duas já apontaram para o site;
 * 3. endereço público informado pela hospedagem do backend;
 * 4. origem da própria requisição (host que recebeu a chamada; no
 *    encaminhamento do site, esse host já é o do backend).
 * Cabeçalhos de encaminhamento do site são ignorados de propósito:
 * eles apontariam o download de volta para o caminho com teto.
 */
export function resolvePublicBaseUrl(req: Request | undefined, url: URL): string {
  void req;
  const backend = toOrigin(process.env.BACKEND_URL);
  if (backend) return backend;

  const publicBase = toOrigin(process.env.PUBLIC_BASE_URL);
  const frontend = toOrigin(process.env.FRONTEND_URL);
  if (publicBase && publicBase !== frontend) return publicBase;

  const hosted = toOrigin(process.env.RENDER_EXTERNAL_URL);
  if (hosted) return hosted;

  return toOrigin(url.origin) ?? url.origin;
}
