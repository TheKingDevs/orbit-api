import { DangerError, InvalidParameterError, WarningError } from '@errors/index';
import type { BtchMediaKind, IBtchDownloaderService } from '@interface/IBtchDownloader';
import type { BtchDownloadPlatform } from '@apptypes/download.type';
import { Logger } from '@utils/logger';
import { fetchSafeUrl, validateSafeUrl } from '@utils/urlSecurity.util';
import type { TrustedPlatform } from '@utils/urlSecurity.util';
import { readTextWithLimit } from '@utils/responseLimit.util';
import { providerTimeoutMs } from '@utils/timeout.util';
import { mediaTypeMismatch } from '@utils/mediaMismatch.util';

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

export interface NormalizedMediaItem {
  type: 'video' | 'image' | 'gif';
  url: string;
  thumbnail?: string;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function asHttpUrl(value: unknown): string | undefined {
  return typeof value === 'string' && /^https:\/\//i.test(value) ? value : undefined;
}

function mediaKindOf(value: unknown, url?: string): 'video' | 'image' | 'gif' {
  const text = typeof value === 'string' ? value.toLowerCase() : '';
  if (text.includes('video')) return 'video';
  if (text.includes('gif')) return 'gif';
  if (text.includes('image') || text.includes('photo')) return 'image';
  if (url && /\.(?:mp4|webm|mov)(?:[?#]|$)/i.test(url)) return 'video';
  if (url && /\.gif(?:[?#]|$)/i.test(url)) return 'gif';
  return 'image';
}

/** Filtra pela mídia pedida; sem o tipo pedido, é erro real (não vazio). */
export function filterMediaKind(
  items: NormalizedMediaItem[],
  type: BtchMediaKind,
  label: string
): NormalizedMediaItem[] {
  if (type === 'auto') return items;
  const filtered = items.filter(item => item.type === type || (type === 'image' && item.type === 'gif'));
  if (filtered.length === 0) {
    if (items.length === 0) {
      throw new WarningError('Esta publicação não contém mídia.', 422);
    }
    // A publicação existe, só não é do tipo pedido: erro direto (422)
    // dizendo o que ela é, em vez de falha genérica de serviço.
    const actual = items[0]?.type ?? (type === 'image' ? 'video' : 'image');
    throw mediaTypeMismatch(actual);
  }
  return filtered;
}

function mediaResponse(
  items: NormalizedMediaItem[],
  extra: Record<string, unknown>
): Record<string, unknown> {
  const first = items[0];
  const images = items.filter(item => item.type !== 'video').map(item => item.url);
  return {
    status: true,
    success: true,
    type: first?.type ?? 'image',
    mediaType: first?.type ?? 'image',
    downloadUrl: first?.url,
    download: first?.url,
    ...(first?.type === 'video' ? { video: first.url } : {}),
    ...(first && first.type !== 'video' ? { image: first.url } : {}),
    images,
    total: items.length,
    media: items,
    url: items.map(item => ({ type: item.type, url: item.url, thumbnail: item.thumbnail })),
    ...extra
  };
}

/**
 * Normaliza a resposta do Threads para o mesmo contrato das outras
 * mídias (downloadUrl/media/images), mantendo os campos antigos.
 * Resposta sem link de mídia real vira erro, nunca sucesso vazio.
 */
export function normalizeThreadsResponse(
  response: Record<string, unknown>,
  type: BtchMediaKind = 'auto'
): Record<string, unknown> {
  const items: NormalizedMediaItem[] = [];
  const push = (kind: unknown, value: unknown, thumbnail?: unknown) => {
    const url = asHttpUrl(value);
    if (url && !items.some(item => item.url === url)) {
      items.push({ type: mediaKindOf(kind, url), url, thumbnail: asHttpUrl(thumbnail) });
    }
  };

  push(response.type, response.video);
  push(response.type, response.image);
  if (Array.isArray(response.images)) {
    for (const image of response.images) push('image', asRecord(image).url ?? image);
  }
  if (Array.isArray(response.media)) {
    for (const entry of response.media) {
      const item = asRecord(entry);
      push(item.type, item.url ?? item.download, item.thumbnail ?? item.thumb);
    }
  }
  if (items.length === 0) push(response.type, response.download);

  if (items.length === 0) {
    throw new DangerError('Não foi possível obter a mídia do Threads.', 502);
  }
  return mediaResponse(filterMediaKind(items, type, 'Threads'), {
    title: typeof response.title === 'string' ? response.title : undefined,
    creator: typeof response.creator === 'string' ? response.creator : undefined
  });
}

/**
 * Normaliza o Google Drive (provedor ou resolução direta) para um
 * contrato único com nome, tamanho, link de download e prévia
 * incorporável do arquivo.
 */
export function normalizeDriveResponse(
  response: Record<string, unknown>,
  rawUrl: string
): Record<string, unknown> {
  const data = asRecord(response.data);
  const filename = (typeof data.filename === 'string' && data.filename)
    || (typeof response.filename === 'string' && response.filename)
    || (typeof response.name === 'string' && response.name)
    || 'arquivo';
  const filesize = data.filesize ?? response.filesize ?? response.size;
  const downloadUrl = asHttpUrl(data.downloadUrl)
    ?? asHttpUrl(response.downloadUrl)
    ?? asHttpUrl(response.download)
    ?? asHttpUrl(response.url);
  if (!downloadUrl) {
    throw new DangerError('Não foi possível obter o arquivo do Google Drive.', 502);
  }
  const fileId = extractDriveFileId(rawUrl) ?? extractDriveFileId(downloadUrl);
  const previewUrl = fileId ? `https://drive.google.com/file/d/${fileId}/preview` : undefined;
  const normalized = {
    filename,
    filesize,
    downloadUrl,
    previewUrl,
    fileId
  };
  return {
    status: true,
    success: true,
    ...normalized,
    name: filename,
    size: filesize,
    download: downloadUrl,
    url: downloadUrl,
    data: normalized
  };
}

/** Extrai usuário e id de uma publicação do X/Twitter. */
export function extractTwitterStatus(rawUrl: string): { user: string; id: string } | undefined {
  const match = rawUrl.match(/(?:x|twitter)\.com\/([A-Za-z0-9_]{1,30})\/status\/(\d{5,30})/i);
  return match ? { user: match[1], id: match[2] } : undefined;
}

function isTrustedMediaHost(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === 'twimg.com' || host.endsWith('.twimg.com');
  } catch {
    return false;
  }
}

/**
 * Foto do X no tamanho original (exportada para testes): sem o
 * parâmetro de tamanho, a origem entrega uma versão reduzida da
 * foto; `name=orig` devolve a original. É entrega por referência,
 * então não custa tempo de servidor. URLs que já trazem tamanho
 * (a fonte primária já devolve `name=orig`) ficam como estão.
 */
export function upgradeTwitterPhotoUrl(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.hostname.toLowerCase() !== 'pbs.twimg.com') return url;
    if (!parsed.pathname.startsWith('/media/')) return url;
    if (parsed.searchParams.has('name')) return url;
    parsed.searchParams.set('name', 'orig');
    return parsed.toString();
  } catch {
    return url;
  }
}

/**
 * Variante de vídeo do X com o maior bitrate (exportada para
 * testes), quando a fonte lista as variantes (`formats`/`variants`
 * com `bitrate` e `url`). Sem variantes utilizáveis, devolve
 * undefined e o chamador mantém a URL principal.
 */
export function pickTwitterVideoVariant(item: Record<string, unknown>): string | undefined {
  const lists = [item.formats, item.variants].filter(Array.isArray) as unknown[][];
  let best: { url: string; bitrate: number } | undefined;
  for (const list of lists) {
    for (const entry of list) {
      const variant = asRecord(entry);
      const url = asHttpUrl(variant.url);
      const bitrate = Number(variant.bitrate) || 0;
      if (!url || !isTrustedMediaHost(url) || bitrate <= 0) continue;
      if (!best || bitrate > best.bitrate) best = { url, bitrate };
    }
  }
  return best?.url;
}

async function fetchPublicJson(url: string): Promise<Record<string, unknown> | undefined> {
  try {
    const response = await fetch(url, {
      headers: { Accept: 'application/json', 'User-Agent': 'OrbitAPI/2.4' },
      signal: AbortSignal.timeout(15_000)
    });
    if (!response.ok) return undefined;
    const text = await readTextWithLimit(response, 1_000_000);
    const data = JSON.parse(text) as unknown;
    return data && typeof data === 'object' && !Array.isArray(data)
      ? data as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Resolução pública da publicação do X/Twitter, sem chave: devolve
 * texto, autor e todas as mídias (fotos e vídeos) com links reais.
 * Host fixo a partir de usuário/id validados — sem SSRF.
 */
async function resolveTwitterPublic(
  rawUrl: string,
  type: BtchMediaKind
): Promise<Record<string, unknown> | undefined> {
  const status = extractTwitterStatus(rawUrl);
  if (!status) return undefined;

  const primary = await fetchPublicJson(
    `https://api.fxtwitter.com/${status.user}/status/${status.id}`
  );
  const tweet = asRecord(primary?.tweet);
  if (Object.keys(tweet).length > 0) {
    const media = asRecord(tweet.media);
    const all = Array.isArray(media.all) ? media.all : [];
    const items: NormalizedMediaItem[] = [];
    for (const entry of all) {
      const item = asRecord(entry);
      const rawUrl = asHttpUrl(item.url);
      if (!rawUrl || !isTrustedMediaHost(rawUrl)) continue;
      const kind = mediaKindOf(item.type, rawUrl);
      const url = kind === 'video'
        ? pickTwitterVideoVariant(item) ?? rawUrl
        : upgradeTwitterPhotoUrl(rawUrl);
      items.push({
        type: kind,
        url,
        thumbnail: asHttpUrl(item.thumbnail_url)
      });
    }
    const author = asRecord(tweet.author);
    const screenName = typeof author.screen_name === 'string' ? author.screen_name : status.user;
    const text = typeof tweet.text === 'string' ? tweet.text : '';
    return mediaResponse(filterMediaKind(items, type, 'Twitter/X'), {
      title: text.slice(0, 200),
      text,
      creator: `@${screenName}`,
      author: typeof author.name === 'string' ? author.name : screenName
    });
  }

  const secondary = await fetchPublicJson(
    `https://api.vxtwitter.com/${status.user}/status/${status.id}`
  );
  if (secondary && Array.isArray(secondary.media_extended)) {
    const items: NormalizedMediaItem[] = [];
    for (const entry of secondary.media_extended) {
      const item = asRecord(entry);
      const rawUrl = asHttpUrl(item.url);
      if (!rawUrl || !isTrustedMediaHost(rawUrl)) continue;
      const kind = mediaKindOf(item.type, rawUrl);
      const url = kind === 'video'
        ? pickTwitterVideoVariant(item) ?? rawUrl
        : upgradeTwitterPhotoUrl(rawUrl);
      items.push({
        type: kind,
        url,
        thumbnail: asHttpUrl(item.thumbnail_url)
      });
    }
    const text = typeof secondary.text === 'string' ? secondary.text : '';
    const screenName = typeof secondary.user_screen_name === 'string'
      ? secondary.user_screen_name
      : status.user;
    return mediaResponse(filterMediaKind(items, type, 'Twitter/X'), {
      title: text.slice(0, 200),
      text,
      creator: `@${screenName}`,
      author: typeof secondary.user_name === 'string' ? secondary.user_name : screenName
    });
  }

  return undefined;
}

/** Normaliza a resposta antiga do provedor para o X/Twitter. */
export function normalizeTwitterResponse(
  response: Record<string, unknown>,
  type: BtchMediaKind = 'auto'
): Record<string, unknown> {
  const items: NormalizedMediaItem[] = [];
  const candidates = Array.isArray(response.url) ? response.url : [];
  for (const entry of candidates) {
    const item = asRecord(entry);
    const url = asHttpUrl(item.url) ?? asHttpUrl(item.download) ?? asHttpUrl(entry);
    if (url && !items.some(existing => existing.url === url)) {
      items.push({ type: mediaKindOf(item.type, url), url, thumbnail: asHttpUrl(item.thumbnail) });
    }
  }
  const direct = asHttpUrl(response.video) ?? asHttpUrl(response.image) ?? asHttpUrl(response.download);
  if (items.length === 0 && direct) {
    items.push({ type: mediaKindOf(response.type, direct), url: direct });
  }
  if (items.length === 0) {
    // Sucesso vazio do provedor (title "", url [{},{}]) não é sucesso.
    throw new DangerError('Não foi possível obter a mídia do Twitter/X.', 502);
  }
  return mediaResponse(filterMediaKind(items, type, 'Twitter/X'), {
    title: typeof response.title === 'string' ? response.title : '',
    creator: typeof response.creator === 'string' ? response.creator : undefined
  });
}

class BtchDownloaderService implements IBtchDownloaderService {
  async download(
    platform: BtchDownloadPlatform,
    rawUrl: string | undefined | null,
    type: BtchMediaKind = 'auto'
  ): Promise<Record<string, unknown>> {
    const downloader = DOWNLOADERS[platform];
    const url = validateSafeUrl(rawUrl, { platform: downloader.platform, fieldName: 'url' });

    // X/Twitter: a resolução pública devolve texto, autor e todas as
    // mídias; o provedor secundário só entra se ela falhar (ele já
    // devolveu sucesso vazio para publicação com fotos).
    if (platform === 'twitter') {
      const resolved = await resolveTwitterPublic(url, type);
      if (resolved) return resolved;
      Logger.warning('Resolução pública do Twitter/X falhou; usando provedor secundário.', 'Provedor');
    }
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

      const clean = sanitizeResponse(response);
      if (platform === 'threads') return normalizeThreadsResponse(clean, type);
      if (platform === 'google-drive') return normalizeDriveResponse(clean, url);
      return normalizeTwitterResponse(clean, type);
    } catch (error) {
      if (error instanceof InvalidParameterError) throw error;

      // Google Drive: quando o provedor secundário falha, resolve o
      // arquivo público direto (sem provedor). Se o fallback também
      // falhar, devolve o erro original do provedor.
      if (platform === 'google-drive') {
        try {
          Logger.info('Provedor do Google Drive falhou; tentando resolução direta do arquivo público.', 'Provedor');
          return normalizeDriveResponse(await resolveDriveFileDirect(url), url);
        } catch (fallbackError) {
          Logger.error(
            `Falha na resolução direta do Google Drive: ${fallbackError instanceof Error ? fallbackError.message : 'erro desconhecido'}`,
            'Provedor'
          );
        }
      }

      if (error instanceof DangerError || error instanceof WarningError) throw error;

      Logger.error(`Falha em ${downloader.label}: ${error instanceof Error ? error.message : 'erro desconhecido'}`, 'Provedor');
      throw new DangerError(`Falha ao consultar o serviço de ${downloader.label}.`, 502);
    }
  }
}

export const btchDownloaderService = new BtchDownloaderService();
