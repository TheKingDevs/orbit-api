import { DangerError, InvalidParameterError } from '@errors/index';
import type { IBtchDownloaderService } from '@interface/IBtchDownloader';
import type { BtchDownloadPlatform } from '@apptypes/download.type';
import { Logger } from '@utils/logger';
import { fetchSafeUrl, validateSafeUrl } from '@utils/urlSecurity.util';
import type { TrustedPlatform } from '@utils/urlSecurity.util';
import { readTextWithLimit } from '@utils/responseLimit.util';
import { providerTimeoutMs } from '@utils/timeout.util';

type DownloaderName = 'threads' | 'gdrive' | 'twitter';
type DownloaderDefinition = { label: string; platform: TrustedPlatform; method: DownloaderName; endpoint: string };
const MAX_CONCURRENT_CALLS = 4;
let activeCalls = 0;

// Base do provedor de downloads secundário (sobrescrevível por ambiente).
const PROVIDER_BASE = (process.env.BTCH_API_BASE || 'https://backend1.tioo.eu.org').replace(/\/+$/, '');
const CLIENT_VERSION = '6.4.0';

const DOWNLOADERS: Record<BtchDownloadPlatform, DownloaderDefinition> = {
  threads: { label: 'Threads', platform: 'threads', method: 'threads', endpoint: 'threads' },
  'google-drive': { label: 'Google Drive', platform: 'google-drive', method: 'gdrive', endpoint: 'gdrive' },
  twitter: { label: 'Twitter/X', platform: 'twitter', method: 'twitter', endpoint: 'twitter' }
};

/**
 * Cliente direto do provedor, sobre `fetch` (respeita o proxy de egresso do
 * ambiente). Replica a chamada do cliente anterior — mesmo endereço, mesmos
 * cabeçalhos e mesma resposta JSON — sem transporte HTTPS direto, que
 * ignorava o proxy e travava a conexão quando o DNS do ambiente não
 * resolvia o endereço real do provedor.
 */
async function fetchFromProvider(endpoint: string, url: string): Promise<unknown> {
  const target = new URL(`${PROVIDER_BASE}/${endpoint}`);
  target.searchParams.append('url', url);

  const response = await fetch(target, {
    method: 'GET',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': `btch/${CLIENT_VERSION}`,
      'X-Client-Version': CLIENT_VERSION
    },
    signal: AbortSignal.timeout(providerTimeoutMs())
  });

  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const detail =
      data && typeof data === 'object' && typeof (data as Record<string, unknown>).message === 'string'
        ? (data as Record<string, unknown>).message as string
        : `HTTP ${response.status}`;
    throw new Error(String(detail).slice(0, 200));
  }
  return data;
}

function sanitizeResponse(response: unknown): Record<string, unknown> {
  if (!response || typeof response !== 'object' || Array.isArray(response)) {
    return { data: response };
  }

  const clean = { ...(response as Record<string, unknown>) };
  delete clean.developer;
  delete clean.note;
  delete clean.issues;
  return clean;
}

function providerFailure(response: unknown): string | undefined {
  if (!response || typeof response !== 'object' || Array.isArray(response)) return undefined;

  const result = response as Record<string, unknown>;
  if (result.status === false) return 'status';
  // O provedor também sinaliza falha no nível superior
  // ({ status: 500, type: 'error', message: 'Failed request!' }).
  if (typeof result.status === 'number' && result.status >= 400) return 'http';

  // E, em alguns endpoints, devolve HTTP 200 com success: true e a
  // falha só na mensagem ("Request failed with status code 404"): sem
  // link de download, não é sucesso.
  if (
    result.success === true
    && typeof result.message === 'string'
    && /request failed/i.test(result.message)
  ) {
    return 'message';
  }

  const nested = result.result;
  if (!nested || typeof nested !== 'object' || Array.isArray(nested)) return undefined;

  const detail = nested as Record<string, unknown>;
  if (detail.success === false) return 'success';
  if (detail.status === 'error') return 'error';
  if (typeof detail.status === 'number' && detail.status >= 400) return 'http';

  return undefined;
}

/**
 * Extrai o id do arquivo de uma URL pública do Drive
 * (/file/d/<id>/view, /open?id=<id> ou /uc?id=<id>).
 */
function extractDriveFileId(rawUrl: string): string | undefined {
  const match =
    rawUrl.match(/\/file\/d\/([A-Za-z0-9_-]+)/)
    ?? rawUrl.match(/[?&]id=([A-Za-z0-9_-]+)/);
  return match?.[1];
}

/**
 * Resolução direta de arquivo público do Drive, sem provedor: o link
 * `uc?export=download` devolve o arquivo ou, quando o Google exige
 * confirmação (aviso de verificação de vírus), uma página com o link de
 * download confirmado. Devolve metadados + link direto de download.
 * Usado como fallback quando o provedor secundário falha (502/503/504).
 */
async function resolveDriveFileDirect(rawUrl: string): Promise<Record<string, unknown>> {
  const fileId = extractDriveFileId(rawUrl);
  if (!fileId) {
    throw new DangerError('Não foi possível identificar o arquivo do Google Drive.', 400);
  }

  const directUrl = `https://drive.google.com/uc?export=download&id=${fileId}`;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 30_000);
  try {
    let response = await fetchSafeUrl(directUrl, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
      },
      signal: controller.signal
    });
    const contentType = response.headers.get('content-type') ?? '';

    // Página de aviso de verificação de vírus: o download confirmado é
    // um formulário (action + campos id/export/confirm/uuid) para o
    // host de conteúdo do Drive. Monta a URL a partir dele.
    if (contentType.includes('text/html')) {
      const html = await readTextWithLimit(response, 1_000_000).catch(() => '');
      const formMatch = html.match(/<form[^>]*action="([^"]+)"[^>]*>([\s\S]*?)<\/form>/i);
      let confirmedUrl: string | undefined;
      if (formMatch) {
        const params = new URLSearchParams();
        for (const input of formMatch[2].matchAll(/<input[^>]*name="([^"]+)"[^>]*value="([^"]*)"/gi)) {
          params.set(input[1], input[2]);
        }
        if (params.has('id') && params.has('confirm')) {
          const base = formMatch[1].startsWith('http') ? formMatch[1] : 'https://drive.google.com/uc';
          confirmedUrl = `${base}?${params.toString()}`;
        }
      }
      if (!confirmedUrl) {
        throw new DangerError('Não foi possível resolver o arquivo do Google Drive.', 502);
      }
      response = await fetchSafeUrl(confirmedUrl, {
        method: 'HEAD',
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
        },
        signal: controller.signal
      });
      const confirmedType = response.headers.get('content-type') ?? '';
      if (!response.ok || confirmedType.includes('text/html')) {
        throw new DangerError('Não foi possível resolver o arquivo do Google Drive.', 502);
      }
      return {
        status: true,
        name: fileId,
        size: response.headers.get('content-length')
          ? Number(response.headers.get('content-length'))
          : undefined,
        download: confirmedUrl,
        url: confirmedUrl
      };
    }

    if (!response.ok) {
      throw new DangerError('Não foi possível resolver o arquivo do Google Drive.', 502);
    }
    const disposition = response.headers.get('content-disposition') ?? '';
    const nameMatch = disposition.match(/filename\*?=(?:UTF-8''|")?([^";]+)/i);
    return {
      status: true,
      name: nameMatch?.[1] ? decodeURIComponent(nameMatch[1].replace(/"/g, '')) : fileId,
      size: response.headers.get('content-length')
        ? Number(response.headers.get('content-length'))
        : undefined,
      download: directUrl,
      url: directUrl
    };
  } finally {
    clearTimeout(timeoutId);
  }
}

class BtchDownloaderService implements IBtchDownloaderService {
  async download(
    platform: BtchDownloadPlatform,
    rawUrl: string | undefined | null
  ): Promise<Record<string, unknown>> {
    const downloader = DOWNLOADERS[platform];
    const url = validateSafeUrl(rawUrl, { platform: downloader.platform, fieldName: 'url' });
    if (activeCalls >= MAX_CONCURRENT_CALLS) {
      throw new DangerError('O serviço de downloads está ocupado. Tente novamente em instantes.', 503);
    }

    try {
      Logger.info(`Executando download de ${downloader.label} no provedor de downloads`, 'Provedor');
      const operation = Promise.resolve().then(() => fetchFromProvider(downloader.endpoint, url));
      activeCalls += 1;
      let released = false;
      const releaseSlot = () => {
        if (released) return;
        released = true;
        activeCalls = Math.max(0, activeCalls - 1);
      };
      void operation.then(releaseSlot, releaseSlot);

      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      const timeoutError = new Error('provider deadline');
      let response: unknown;
      try {
        response = await Promise.race([
          operation,
          new Promise<never>((_, reject) => {
            timeoutId = setTimeout(() => {
              releaseSlot();
              reject(timeoutError);
            }, providerTimeoutMs());
          })
        ]);
      } catch (error) {
        if (error === timeoutError) {
          throw new DangerError('O serviço externo excedeu o tempo limite.', 504);
        }
        throw error;
      } finally {
        if (timeoutId) clearTimeout(timeoutId);
      }

      if (providerFailure(response)) {
        throw new DangerError(`Não foi possível obter a mídia de ${downloader.label}.`, 502);
      }

      return sanitizeResponse(response);
    } catch (error) {
      if (error instanceof InvalidParameterError) throw error;

      // Google Drive: quando o provedor secundário falha, resolve o
      // arquivo público direto (sem provedor). Se o fallback também
      // falhar, devolve o erro original do provedor.
      if (platform === 'google-drive') {
        try {
          Logger.info('Provedor do Google Drive falhou; tentando resolução direta do arquivo público.', 'Provedor');
          return await resolveDriveFileDirect(url);
        } catch (fallbackError) {
          Logger.error(
            `Falha na resolução direta do Google Drive: ${fallbackError instanceof Error ? fallbackError.message : 'erro desconhecido'}`,
            'Provedor'
          );
        }
      }

      if (error instanceof DangerError) throw error;

      Logger.error(`Falha em ${downloader.label}: ${error instanceof Error ? error.message : 'erro desconhecido'}`, 'Provedor');
      throw new DangerError(`Falha ao consultar o serviço de ${downloader.label}.`, 502);
    }
  }
}

export const btchDownloaderService = new BtchDownloaderService();
