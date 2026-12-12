import { afterEach, describe, expect, test } from 'bun:test';
import { applyCorsHeaders, handleCorsRequest } from '@middlewares/corsMiddleware';
import { getConfiguredCorsOrigins, isAllowedOriginForRequest } from '@utils/cors.util';
import { resolveSeedKeys } from '@utils/db.util';

const ENV_KEYS = ['CORS_ORIGIN', 'FRONTEND_URL', 'PUBLIC_BASE_URL', 'BACKEND_URL', 'RENDER'] as const;
const originalEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));

function clearOriginEnv(): void {
  for (const key of ENV_KEYS) delete process.env[key];
}

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
});

function postWithOrigin(origin: string): Request {
  return new Request('http://backend.local/api/ai/ocr', {
    method: 'POST',
    headers: { Origin: origin, Host: 'backend.local' }
  });
}

describe('origem das chamadas do navegador', () => {
  test('POST com Origin não é recusado pelo CORS mesmo sem origens configuradas', () => {
    clearOriginEnv();
    // Regressão: geração de imagem, OCR, GIF, transcrição e resumos
    // (todos POST) devolviam 403 "Origem não permitida." em produção.
    expect(handleCorsRequest(postWithOrigin('https://app.exemplo.com'))).toBeNull();
  });

  test('preflight de origem desconhecida continua recusado', () => {
    clearOriginEnv();
    const req = new Request('http://backend.local/api/ai/ocr', {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://evil.exemplo.com',
        Host: 'backend.local',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'x-apikey'
      }
    });
    expect(handleCorsRequest(req)?.status).toBe(403);
  });

  test('preflight da origem configurada é aceito com credenciais', () => {
    clearOriginEnv();
    process.env.FRONTEND_URL = 'https://app.exemplo.com';
    const req = new Request('http://backend.local/api/ai/ocr', {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://app.exemplo.com',
        Host: 'backend.local',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'x-apikey, content-type'
      }
    });
    const response = handleCorsRequest(req);
    expect(response?.status).toBe(204);
    expect(response?.headers.get('access-control-allow-origin')).toBe('https://app.exemplo.com');
    expect(response?.headers.get('access-control-allow-credentials')).toBe('true');
  });

  test('PUBLIC_BASE_URL conta como origem configurada', () => {
    clearOriginEnv();
    process.env.PUBLIC_BASE_URL = 'https://app.exemplo.com';
    expect(getConfiguredCorsOrigins().has('https://app.exemplo.com')).toBe(true);
    expect(isAllowedOriginForRequest(postWithOrigin('https://app.exemplo.com'), 'https://app.exemplo.com')).toBe(true);
  });

  test('mesma origem pelo host da requisição é permitida', () => {
    clearOriginEnv();
    const req = postWithOrigin('https://backend.local');
    expect(isAllowedOriginForRequest(req, 'https://backend.local')).toBe(true);
  });

  test('x-forwarded-host só é confiável atrás do proxy de produção', () => {
    clearOriginEnv();
    const headers = { Origin: 'https://app.exemplo.com', Host: 'backend.local', 'X-Forwarded-Host': 'app.exemplo.com' };
    const req = new Request('http://backend.local/api/ai/ocr', { method: 'POST', headers });
    expect(isAllowedOriginForRequest(req, 'https://app.exemplo.com')).toBe(false);

    process.env.RENDER = 'true';
    expect(isAllowedOriginForRequest(req, 'https://app.exemplo.com')).toBe(true);
  });

  test('resposta só ganha cabeçalhos CORS para origem permitida', () => {
    clearOriginEnv();
    const denied = applyCorsHeaders(postWithOrigin('https://evil.exemplo.com'), Response.json({ ok: true }));
    expect(denied.headers.get('access-control-allow-origin')).toBeNull();

    process.env.CORS_ORIGIN = 'https://app.exemplo.com';
    const allowed = applyCorsHeaders(postWithOrigin('https://app.exemplo.com'), Response.json({ ok: true }));
    expect(allowed.headers.get('access-control-allow-origin')).toBe('https://app.exemplo.com');
  });
});

describe('chaves semeadas em produção', () => {
  test('produção sem chaves configuradas não gera chave de desenvolvimento nem semeia conta', () => {
    const keys = resolveSeedKeys({ NODE_ENV: 'production', OWNER_EMAIL: 'owner@exemplo.com' });
    expect(keys.generatedDevKeys).toBe(false);
    expect(keys.ownerKey).toBe('');
    expect(keys.adminKey).toBe('');
    expect(keys.publicKey).toBe('');
  });

  test('produção com chaves configuradas usa exatamente as do ambiente', () => {
    const keys = resolveSeedKeys({
      NODE_ENV: 'production',
      OWNER_EMAIL: 'owner@exemplo.com',
      OWNER_API_KEY: 'chave-owner',
      ADMIN_API_KEY: 'chave-admin',
      PUBLIC_API_KEY: 'chave-public'
    });
    expect(keys.generatedDevKeys).toBe(false);
    expect(keys.ownerKey).toBe('chave-owner');
    expect(keys.adminKey).toBe('chave-admin');
    expect(keys.publicKey).toBe('chave-public');
  });

  test('fora de produção gera chave efêmera apenas para desenvolvimento', () => {
    const keys = resolveSeedKeys({ NODE_ENV: 'development' });
    expect(keys.generatedDevKeys).toBe(true);
    expect(keys.adminKey.startsWith('orb_')).toBe(true);
    expect(keys.publicKey.startsWith('orb_')).toBe(true);
  });
});
