import { DangerError, InvalidParameterError } from '@errors/index';
import type { IBtchDownloaderService } from '@interface/IBtchDownloader';
import type { BtchDownloadPlatform } from '@apptypes/download.type';
import { Logger } from '@utils/logger';
import { validateSafeUrl } from '@utils/urlSecurity.util';
import type { TrustedPlatform } from '@utils/urlSecurity.util';
import { providerTimeoutMs } from '@utils/timeout.util';

type DownloaderName = 'spotify' | 'threads' | 'gdrive' | 'capcut' | 'twitter';
type DownloaderDefinition = { label: string; platform: TrustedPlatform; method: DownloaderName; endpoint: string };
const MAX_CONCURRENT_CALLS = 4;
let activeCalls = 0;

// Base do provedor de downloads secundário (sobrescrevível por ambiente).
const PROVIDER_BASE = (process.env.BTCH_API_BASE || 'https://backend1.tioo.eu.org').replace(/\/+$/, '');
const CLIENT_VERSION = '6.4.0';

const DOWNLOADERS: Record<BtchDownloadPlatform, DownloaderDefinition> = {
  spotify: { label: 'Spotify', platform: 'spotify', method: 'spotify', endpoint: 'spotify' },
  threads: { label: 'Threads', platform: 'threads', method: 'threads', endpoint: 'threads' },
  'google-drive': { label: 'Google Drive', platform: 'google-drive', method: 'gdrive', endpoint: 'gdrive' },
  capcut: { label: 'CapCut', platform: 'capcut', method: 'capcut', endpoint: 'capcut' },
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

  const nested = result.result;
  if (!nested || typeof nested !== 'object' || Array.isArray(nested)) return undefined;

  const detail = nested as Record<string, unknown>;
  if (detail.success === false) return 'success';
  if (detail.status === 'error') return 'error';
  if (typeof detail.status === 'number' && detail.status >= 400) return 'http';

  return undefined;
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
      if (error instanceof InvalidParameterError || error instanceof DangerError) throw error;

      Logger.error(`Falha em ${downloader.label}: ${error instanceof Error ? error.message : 'erro desconhecido'}`, 'Provedor');
      throw new DangerError(`Falha ao consultar o serviço de ${downloader.label}.`, 502);
    }
  }
}

export const btchDownloaderService = new BtchDownloaderService();
