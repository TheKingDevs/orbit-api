import { DangerError, InvalidParameterError, WarningError } from '@errors/index';
import type { BtchMediaKind, IBtchDownloaderService } from '@interface/IBtchDownloader';
import type { BtchDownloadPlatform } from '@apptypes/download.type';
import { Logger } from '@utils/logger';
import { fetchSafeUrl, validateSafeUrl } from '@utils/urlSecurity.util';
import type { TrustedPlatform } from '@utils/urlSecurity.util';
import { readJsonWithLimit, readTextWithLimit } from '@utils/responseLimit.util';
import { providerTimeoutMs } from '@utils/timeout.util';
import { mediaTypeMismatch } from '@utils/mediaMismatch.util';
import { storageService } from '@services/storage.service';
import { cobaltService } from '@services/cobalt.service';
import { cleanMetadata } from '@utils/metadata.util';
import { TtlCache, canonicalMediaUrl, hashParams, shareInflight, estimatedByteSize } from '@utils/ttlCache.util';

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

  const data = await readJsonWithLimit(response, 2 * 1024 * 1024).catch(() => null);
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
export function extractDriveFileId(rawUrl: string): string | undefined {
  const match =
    rawUrl.match(/\/(?:file|document|spreadsheets|presentation|drawings|forms)\/d\/([A-Za-z0-9_-]+)/)
    ?? rawUrl.match(/[?&]id=([A-Za-z0-9_-]+)/);
  return match?.[1];
}

/** Chave de recurso do link compartilhado, quando presente. */
export function extractDriveResourceKey(rawUrl: string): string | undefined {
  try {
    const key = new URL(rawUrl).searchParams.get('resourcekey');
    return key && /^[A-Za-z0-9_-]+$/.test(key) ? key : undefined;
  } catch {
    return undefined;
  }
}

/** Link de pasta não é arquivo: erro simples dizendo o que enviar. */
export function isDriveFolderUrl(rawUrl: string): boolean {
  return /drive\.google\.com\/(?:drive\/(?:u\/\d+\/)?folders\/|embeddedfolderview)/i.test(rawUrl);
}

/**
 * Documento nativo (documento/planilha/apresentação) não baixa pelo
 * link de arquivo: a exportação pública entrega o arquivo de verdade
 * (PDF/XLSX). Devolve o tipo e a URL de exportação, ou undefined
 * para arquivo comum.
 */
export function driveNativeExport(rawUrl: string): { kind: string; exportUrl: string; extension: string } | undefined {
  const match = rawUrl.match(/\/(document|spreadsheets|presentation|drawings)\/d\/([A-Za-z0-9_-]+)/);
  if (!match) return undefined;
  const [, kind, fileId] = match;
  const format = kind === 'spreadsheets' ? 'xlsx' : 'pdf';
  return {
    kind,
    exportUrl: `https://docs.google.com/${kind}/d/${fileId}/export?format=${format}`,
    extension: format
  };
}

const DRIVE_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

/** Nome real do arquivo no cabeçalho de download, com acento certo. */
export function driveFilenameFromDisposition(disposition: string | null | undefined): string | undefined {
  if (!disposition) return undefined;
  const encoded = disposition.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
  const plain = disposition.match(/filename="?([^";]+)"?/i)?.[1];
  const raw = (encoded ?? plain)?.trim();
  if (!raw) return undefined;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

interface DriveProbe {
  ok: boolean;
  name?: string;
  size?: number;
}

/** Confere que o endereço responde o arquivo, não uma página. */
async function probeDriveFile(url: string): Promise<DriveProbe> {
  try {
    const response = await fetchSafeUrl(url, {
      method: 'HEAD',
      headers: { 'User-Agent': DRIVE_USER_AGENT },
      signal: AbortSignal.timeout(20_000)
    });
    const contentType = response.headers.get('content-type') ?? '';
    await response.body?.cancel().catch(() => undefined);
    if (!response.ok || contentType.includes('text/html')) return { ok: false };
    const size = Number(response.headers.get('content-length'));
    return {
      ok: true,
      name: driveFilenameFromDisposition(response.headers.get('content-disposition')),
      size: Number.isFinite(size) && size > 0 ? size : undefined
    };
  } catch {
    return { ok: false };
  }
}

/**
 * Resolução direta de arquivo público do Drive, sem provedor. O
 * link natural copiado do compartilhamento (/file/d/ID/view e
 * variantes /open?id=, /uc?id=) é o caminho principal: o endereço
 * de download devolve o arquivo ou, quando exige confirmação
 * (aviso de verificação), uma página com o link confirmado.
 *
 * Documento nativo compartilhado também chega no formato de
 * arquivo (/file/d/ID/view): nesse formato o download direto
 * responde página de erro, e a exportação pública é quem entrega
 * o arquivo. Sem reconhecer isso, arquivo público era recusado
 * como "não está público" só pelo formato do link.
 */
async function resolveDriveFileDirect(rawUrl: string): Promise<Record<string, unknown>> {
  if (isDriveFolderUrl(rawUrl)) {
    throw new WarningError(
      'Este link é de uma pasta. Envie o link do arquivo dentro dela, compartilhado como "qualquer pessoa com o link".',
      422
    );
  }
  const resourceKey = extractDriveResourceKey(rawUrl);
  const withResourceKey = (url: string) =>
    resourceKey ? `${url}${url.includes('?') ? '&' : '?'}resourcekey=${resourceKey}` : url;

  const native = driveNativeExport(rawUrl);
  if (native) {
    const exportUrl = withResourceKey(native.exportUrl);
    const probe = await probeDriveFile(exportUrl);
    if (!probe.ok) {
      throw new WarningError(
        'Este documento não está público. Compartilhe como "qualquer pessoa com o link" ou exporte o arquivo e envie o link do arquivo exportado.',
        422
      );
    }
    return {
      status: true,
      name: probe.name ?? `documento.${native.extension}`,
      size: probe.size,
      download: exportUrl,
      url: exportUrl
    };
  }

  const fileId = extractDriveFileId(rawUrl);
  if (!fileId) {
    throw new DangerError('Não foi possível identificar o arquivo do Google Drive. Envie o link de compartilhamento do arquivo.', 400);
  }

  const directUrl = withResourceKey(`https://drive.google.com/uc?export=download&id=${fileId}`);
  const directProbe = await probeDriveFile(directUrl);
  if (directProbe.ok) {
    return {
      status: true,
      name: directProbe.name ?? fileId,
      size: directProbe.size,
      download: directUrl,
      url: directUrl
    };
  }

  // Página de confirmação (arquivo grande): o download confirmado é
  // um formulário com os campos do pedido. Monta o endereço a
  // partir dele e confere que responde arquivo.
  try {
    const page = await fetchSafeUrl(directUrl, {
      headers: { 'User-Agent': DRIVE_USER_AGENT },
      signal: AbortSignal.timeout(20_000)
    });
    const contentType = page.headers.get('content-type') ?? '';
    if (contentType.includes('text/html')) {
      const html = await readTextWithLimit(page, 1_000_000).catch(() => '');
      const formMatch = html.match(/<form[^>]*action="([^"]+)"[^>]*>([\s\S]*?)<\/form>/i);
      if (formMatch) {
        const params = new URLSearchParams();
        for (const input of formMatch[2].matchAll(/<input[^>]*name="([^"]+)"[^>]*value="([^"]*)"/gi)) {
          params.set(input[1], input[2]);
        }
        if (params.has('id') && params.has('confirm')) {
          const base = formMatch[1].startsWith('http') ? formMatch[1] : 'https://drive.google.com/uc';
          const confirmedUrl = `${base}?${params.toString()}`;
          const confirmedProbe = await probeDriveFile(confirmedUrl);
          if (confirmedProbe.ok) {
            return {
              status: true,
              name: confirmedProbe.name ?? fileId,
              size: confirmedProbe.size,
              download: confirmedUrl,
              url: confirmedUrl
            };
          }
        }
      }
    } else {
      await page.body?.cancel().catch(() => undefined);
    }
  } catch {
    // Segue para reconhecer documento nativo no formato de arquivo.
  }

  // Documento nativo no formato de arquivo: só a exportação do tipo
  // certo responde arquivo; as outras respondem página de erro.
  const nativeKinds = [
    { kind: 'document', extension: 'pdf' },
    { kind: 'spreadsheets', extension: 'xlsx' },
    { kind: 'presentation', extension: 'pdf' },
    { kind: 'drawings', extension: 'pdf' }
  ] as const;
  const probes = await Promise.all(nativeKinds.map(async ({ kind, extension }) => {
    const exportUrl = withResourceKey(
      `https://docs.google.com/${kind}/d/${fileId}/export?format=${extension}`
    );
    return { exportUrl, extension, probe: await probeDriveFile(exportUrl) };
  }));
  const nativeHit = probes.find(entry => entry.probe.ok);
  if (nativeHit) {
    return {
      status: true,
      name: nativeHit.probe.name ?? `documento.${nativeHit.extension}`,
      size: nativeHit.probe.size,
      download: nativeHit.exportUrl,
      url: nativeHit.exportUrl
    };
  }

  throw new WarningError(
    'Este arquivo não está público. Compartilhe como "qualquer pessoa com o link" e tente novamente.',
    422
  );
}

export interface NormalizedMediaItem {
  type: 'video' | 'image' | 'gif';
  url: string;
  thumbnail?: string;
  width?: number;
  height?: number;
  hasAudio?: boolean;
  duration?: number;
}

/**
 * Melhor variante de vídeo entre as listadas (exportada para testes):
 * com faixa de áudio primeiro e, entre elas, a maior sem passar de
 * 1080 no lado menor. A escolha antiga pegava a primeira URL da
 * lista — medida em 400×300 e sem som.
 */
export function pickBestVideoVariant(variants: NormalizedMediaItem[]): NormalizedMediaItem | undefined {
  const videos = variants.filter(item => item.type === 'video');
  if (videos.length === 0) return undefined;
  const shortSide = (item: NormalizedMediaItem) => {
    const width = item.width || 0;
    const height = item.height || 0;
    return width > 0 && height > 0 ? Math.min(width, height) : Math.max(width, height);
  };
  return [...videos].sort((a, b) => {
    const audioA = a.hasAudio === false ? 0 : 1;
    const audioB = b.hasAudio === false ? 0 : 1;
    if (audioA !== audioB) return audioB - audioA;
    const sideA = shortSide(a);
    const sideB = shortSide(b);
    const scoreA = sideA > 1080 ? 1080 - (sideA - 1080) : sideA;
    const scoreB = sideB > 1080 ? 1080 - (sideB - 1080) : sideB;
    return scoreB - scoreA;
  })[0];
}

function variantItems(entry: Record<string, unknown>): NormalizedMediaItem[] {
  const lists = [entry.variants, entry.formats, entry.video_versions, entry.videoVersions]
    .filter(Array.isArray) as unknown[][];
  const items: NormalizedMediaItem[] = [];
  for (const list of lists) {
    for (const raw of list) {
      const variant = asRecord(raw);
      const url = asHttpUrl(variant.url) ?? asHttpUrl(variant.download);
      if (!url) continue;
      items.push({
        type: 'video',
        url,
        width: Number(variant.width) || undefined,
        height: Number(variant.height) || undefined,
        hasAudio: variant.has_audio === false || variant.hasAudio === false
          || variant.acodec === 'none' || variant.audio === false
          ? false
          : variant.has_audio === true || variant.hasAudio === true
            || (typeof variant.acodec === 'string' && variant.acodec !== 'none')
            ? true
            : undefined
      });
    }
  }
  return items;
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
 * Miniatura recortada da rede de mídia (ex.: variante s150x150):
 * é a capa reduzida da publicação, não a mídia. Entregar isso como
 * foto baixada engana quem pede o arquivo.
 */
export function isThumbnailOnlyUrl(url: string): boolean {
  if (/profile_pic/i.test(url)) return true;
  const sized = url.match(/(?:^|[_/-])s(\d{2,4})x(\d{2,4})(?:[_./-]|$)/i);
  return Boolean(sized && Math.max(Number(sized[1]), Number(sized[2])) <= 320);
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
  const push = (kind: unknown, value: unknown, thumbnail?: unknown, extra?: Partial<NormalizedMediaItem>) => {
    const url = asHttpUrl(value);
    if (!url || items.some(item => item.url === url)) return;
    const itemType = mediaKindOf(kind, url);
    // Capa/miniatura não é a mídia pedida: fora da lista. Se só
    // restar miniatura, a resposta vira o erro honesto abaixo.
    if (itemType !== 'video' && isThumbnailOnlyUrl(url)) return;
    items.push({ type: itemType, url, thumbnail: asHttpUrl(thumbnail), ...extra });
  };

  push(response.type, response.video);
  push(response.type, response.image);
  if (Array.isArray(response.videos)) {
    for (const video of response.videos) {
      const entry = asRecord(video);
      const variants = variantItems(entry);
      if (variants.length > 0) {
        for (const variant of variants) push('video', variant.url, entry.thumbnail ?? entry.thumb, variant);
      } else {
        push('video', entry.url ?? entry.download ?? video, entry.thumbnail ?? entry.thumb, {
          width: Number(entry.width) || undefined,
          height: Number(entry.height) || undefined
        });
      }
    }
  }
  if (Array.isArray(response.images)) {
    for (const image of response.images) push('image', asRecord(image).url ?? image);
  }
  if (Array.isArray(response.media)) {
    for (const entry of response.media) {
      const item = asRecord(entry);
      const variants = variantItems(item);
      if (variants.length > 0) {
        for (const variant of variants) push('video', variant.url, item.thumbnail ?? item.thumb, variant);
      } else {
        push(item.type, item.url ?? item.download, item.thumbnail ?? item.thumb, {
          width: Number(item.width) || undefined,
          height: Number(item.height) || undefined,
          hasAudio: item.has_audio === false || item.hasAudio === false ? false : undefined
        });
      }
    }
  }
  if (items.length === 0) push(response.type, response.download);

  if (items.length === 0) {
    throw new DangerError(
      'Não foi possível obter a mídia deste post. Confira se ele é público e tem foto ou vídeo.',
      502
    );
  }

  // Várias variantes do mesmo vídeo viram uma só: a melhor com som.
  // Vídeos distintos de um carrossel têm dimensões/URLs próprias e
  // são mantidos quando há mais de um item de mídia não-vídeo ou
  // quando as variantes não trazem dimensões para comparar.
  const videos = items.filter(item => item.type === 'video');
  const others = items.filter(item => item.type !== 'video');
  const best = pickBestVideoVariant(videos);
  const collapsed = best && videos.length > 1 && videos.some(item => item.width || item.height)
    ? [best, ...others]
    : items;

  return mediaResponse(filterMediaKind(collapsed, type, 'Threads'), {
    title: typeof response.title === 'string' ? response.title : undefined,
    creator: typeof response.creator === 'string' ? response.creator : undefined
  });
}

export interface ThreadsPublicMedia {
  items: NormalizedMediaItem[];
  title?: string;
  creator?: string;
  /** A página declara vídeo, mas não expõe o fluxo: a capa não vale como mídia. */
  declaredVideoWithoutStream?: boolean;
}

function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function metaContent(html: string, property: string): string | undefined {
  const escaped = property.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const patterns = [
    new RegExp(`<meta[^>]+property=["']${escaped}["'][^>]+content=["']([^"']+)["']`, 'i'),
    new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+property=["']${escaped}["']`, 'i'),
    new RegExp(`<meta[^>]+name=["']${escaped}["'][^>]+content=["']([^"']+)["']`, 'i'),
    new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+name=["']${escaped}["']`, 'i')
  ];
  for (const pattern of patterns) {
    const match = html.match(pattern);
    if (match?.[1]) {
      const value = decodeHtmlEntities(match[1]).trim();
      if (value) return value;
    }
  }
  return undefined;
}

/** Mídia da página pública só entra vinda da rede de mídia da plataforma. */
function isThreadsMediaHost(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === 'cdninstagram.com' || host.endsWith('.cdninstagram.com')
      || host === 'fbcdn.net' || host.endsWith('.fbcdn.net');
  } catch {
    return false;
  }
}

/**
 * Leitura pública da publicação do Threads (exportada para testes):
 * os metadados de compartilhamento da própria página trazem a foto
 * em tamanho real ou o fluxo de vídeo, o texto e o autor, sem login.
 * É o caminho que resolve quando a resolução externa falha ou o
 * provedor secundário demora/retorna só a miniatura. Publicação de
 * vídeo sem fluxo exposto não entrega a capa como se fosse a mídia.
 */
export function parseThreadsPublicPage(html: string): ThreadsPublicMedia {
  const imageUrl = metaContent(html, 'og:image') ?? metaContent(html, 'twitter:image');
  const videoUrl = metaContent(html, 'og:video:secure_url')
    ?? metaContent(html, 'og:video:url')
    ?? metaContent(html, 'og:video')
    ?? metaContent(html, 'twitter:player:stream');
  const ogType = metaContent(html, 'og:type') ?? '';
  const twitterCard = metaContent(html, 'twitter:card') ?? '';
  const declaredVideo = /video/i.test(ogType) || /player/i.test(twitterCard);
  const description = metaContent(html, 'og:description') ?? metaContent(html, 'twitter:description');
  const ogTitle = metaContent(html, 'og:title') ?? '';
  const creatorMatch = ogTitle.match(/\(@([A-Za-z0-9._]{1,30})\)/);
  const extra = {
    title: description ? description.slice(0, 500) : undefined,
    creator: creatorMatch ? `@${creatorMatch[1]}` : undefined
  };

  if (videoUrl && /^https:\/\//i.test(videoUrl) && isThreadsMediaHost(videoUrl)) {
    return {
      items: [{
        type: 'video',
        url: videoUrl,
        thumbnail: imageUrl && isThreadsMediaHost(imageUrl) ? imageUrl : undefined,
        hasAudio: true
      }],
      ...extra
    };
  }
  if (declaredVideo) {
    return { items: [], declaredVideoWithoutStream: true, ...extra };
  }
  if (
    imageUrl && /^https:\/\//i.test(imageUrl) && isThreadsMediaHost(imageUrl)
    && !isThumbnailOnlyUrl(imageUrl)
  ) {
    return {
      items: [{
        type: 'image',
        url: imageUrl,
        width: Number(metaContent(html, 'og:image:width')) || undefined,
        height: Number(metaContent(html, 'og:image:height')) || undefined
      }],
      ...extra
    };
  }
  return { items: [], ...extra };
}

/** Usuário e código de uma publicação do Threads, validados. */
export function extractThreadsPost(rawUrl: string): { user: string; code: string } | undefined {
  const match = rawUrl.match(/threads\.(?:com|net)\/@([A-Za-z0-9._]{1,30})\/post\/([A-Za-z0-9_-]{1,30})/i);
  return match ? { user: match[1], code: match[2] } : undefined;
}

/**
 * Busca só o começo da página pública: os metadados de
 * compartilhamento ficam no topo, então não é preciso baixar a
 * página inteira (centenas de KB) para resolver a mídia.
 */
async function readHeadText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return readTextWithLimit(response, maxBytes).catch(() => '');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

async function fetchThreadsPublic(
  rawUrl: string,
  signal?: AbortSignal
): Promise<ThreadsPublicMedia | undefined> {
  const post = extractThreadsPost(rawUrl);
  if (!post) return undefined;
  try {
    // Host e caminho fixos a partir de usuário/código validados.
    const response = await fetchSafeUrl(
      `https://www.threads.com/@${post.user}/post/${post.code}`,
      {
        headers: {
          // Sem identificação de navegador completo a página pública
          // vem com os metadados de compartilhamento; com ela, a
          // origem devolve a casca do aplicativo sem mídia.
          'User-Agent': 'Mozilla/5.0',
          Accept: 'text/html,application/xhtml+xml',
          'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8'
        },
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(8_000)])
          : AbortSignal.timeout(8_000)
      },
      { platform: 'threads' }
    );
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return undefined;
    }
    const html = await readHeadText(response, 256 * 1024);
    const parsed = parseThreadsPublicPage(html);
    return parsed.items.length > 0 || parsed.declaredVideoWithoutStream ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export type DriveFileKind = 'video' | 'audio' | 'image' | 'gif' | 'file';

/**
 * Tipo do arquivo do Drive pela extensão do nome real (exportada
 * para testes): mídia toca/mostra no player próprio; documento,
 * planilha e demais arquivos são apresentados limpos, com nome,
 * tamanho e download — nunca numa prévia incorporada de terceiro,
 * que o navegador bloqueia.
 */
export function driveFileKind(filename: string): DriveFileKind {
  const extension = filename.split('.').pop()?.toLowerCase() ?? '';
  if (['mp4', 'webm', 'mov', 'mkv'].includes(extension)) return 'video';
  if (['mp3', 'm4a', 'ogg', 'oga', 'opus'].includes(extension)) return 'audio';
  if (extension === 'gif') return 'gif';
  if (['jpg', 'jpeg', 'png', 'webp'].includes(extension)) return 'image';
  return 'file';
}

/**
 * Normaliza o Google Drive (provedor ou resolução direta) para um
 * contrato único com nome, tamanho, tipo e link de download. Para
 * mídia, previewUrl é o próprio arquivo (player/imagem daqui, com
 * link assinado na entrega); para documento, não há previewUrl.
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
  const mediaType = driveFileKind(filename);
  const previewUrl = mediaType === 'file' ? undefined : downloadUrl;
  const normalized = {
    filename,
    filesize,
    downloadUrl,
    previewUrl,
    mediaType,
    fileId
  };
  return {
    status: true,
    success: true,
    message: 'arquivo pronto para baixar!',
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
 * Variante de vídeo do X reproduzível no navegador (exportada para
 * testes), quando a fonte lista as variantes (`formats`/`variants`
 * com `bitrate` e `url`). Medido numa publicação nova: a escolha
 * antiga pegava 2538×1080 a 10,4 Mbps (o lado menor cabia no teto,
 * a largura não) e a prévia não abria. O teto é o mesmo dos outros
 * vídeos: lado menor até 720 e largura até 1920, maior bitrate
 * dentro disso. Lista de reprodução e codec não compatível com o
 * navegador ficam fora. Sem variante utilizável, devolve undefined
 * e o chamador mantém a URL principal.
 */
export function pickTwitterVideoVariant(item: Record<string, unknown>): string | undefined {
  const lists = [item.formats, item.variants].filter(Array.isArray) as unknown[][];
  const variants: Array<{ url: string; bitrate: number; width: number; height: number; shortSide: number }> = [];
  const seen = new Set<string>();
  for (const list of lists) {
    for (const entry of list) {
      const variant = asRecord(entry);
      const url = asHttpUrl(variant.url);
      const bitrate = Number(variant.bitrate) || 0;
      if (!url || seen.has(url) || !isTrustedMediaHost(url) || bitrate <= 0) continue;
      if (!/\.mp4(?:[?#]|$)/i.test(url)) continue;
      const codec = typeof variant.codec === 'string' ? variant.codec.toLowerCase() : '';
      if (codec && !/h264|avc/.test(codec)) continue;
      const contentType = typeof variant.content_type === 'string' ? variant.content_type : '';
      if (contentType && contentType !== 'video/mp4') continue;
      const size = url.match(/\/(\d+)x(\d+)\//);
      const width = Number(variant.width) || Number(size?.[1]) || 0;
      const height = Number(variant.height) || Number(size?.[2]) || 0;
      const shortSide = width > 0 && height > 0 ? Math.min(width, height) : 0;
      seen.add(url);
      variants.push({ url, bitrate, width, height, shortSide });
    }
  }
  if (variants.length === 0) return undefined;
  // Teto reproduzível na prévia: até 1920x1080. Variante mais
  // larga que isso (ex.: 2538x1080 a 10 Mbps) é a que não abria.
  const playable = variants.filter(variant =>
    variant.width > 0 && variant.width <= 1920 && variant.height > 0 && variant.height <= 1080);
  if (playable.length > 0) {
    return playable.sort((a, b) => b.bitrate - a.bitrate)[0].url;
  }
  // Só variantes grandes: a menor delas, nunca a maior.
  const sized = variants.filter(variant => variant.shortSide > 0);
  if (sized.length > 0) {
    return sized.sort((a, b) => a.shortSide - b.shortSide || a.bitrate - b.bitrate)[0].url;
  }
  // Sem dimensão declarada, bitrate moderado é o teto seguro.
  const moderate = variants.filter(variant => variant.bitrate <= 4_000_000);
  if (moderate.length > 0) {
    return moderate.sort((a, b) => b.bitrate - a.bitrate)[0].url;
  }
  return variants.sort((a, b) => a.bitrate - b.bitrate)[0].url;
}

async function fetchPublicJson(url: string): Promise<Record<string, unknown> | undefined> {
  try {
    const response = await fetch(url, {
      headers: { Accept: 'application/json', 'User-Agent': 'OrbitAPI/2.4' },
      signal: AbortSignal.timeout(8_000)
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
export interface TwitterResolvedMedia {
  items: NormalizedMediaItem[];
  title?: string;
  text?: string;
  creator?: string;
  author?: string;
}

async function resolveTwitterPublic(
  rawUrl: string
): Promise<TwitterResolvedMedia | undefined> {
  const status = extractTwitterStatus(rawUrl);
  if (!status) return undefined;

  // Fonte principal primeiro; a reserva entra com atraso curto se a
  // principal demorar, em vez de só começar depois dela falhar
  // (antes: até 15s + 15s em série no pior caso). Erro de tipo
  // definitivo da principal responde na hora, sem esperar a reserva.
  let secondaryPromise: Promise<TwitterResolvedMedia | undefined> | undefined;
  const startSecondary = () => {
    secondaryPromise ??= resolveTwitterSecondary(status);
    // Sem uso quando a principal resolve: evita rejeição não tratada.
    void secondaryPromise.catch(() => undefined);
    return secondaryPromise;
  };
  const timer = setTimeout(startSecondary, 2_500);
  timer.unref?.();

  try {
    const primary = await resolveTwitterPrimary(status);
    if (primary) return primary;
  } catch (error) {
    if (!secondaryPromise) throw error;
    const secondary = await secondaryPromise.catch(() => undefined);
    if (secondary) return secondary;
    throw error;
  } finally {
    clearTimeout(timer);
  }
  // Principal sem mídia: a reserva começa já, sem esperar o atraso.
  return startSecondary();
}

async function resolveTwitterPrimary(
  status: { user: string; id: string }
): Promise<TwitterResolvedMedia | undefined> {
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
        thumbnail: asHttpUrl(item.thumbnail_url),
        width: Number(item.width) || undefined,
        height: Number(item.height) || undefined,
        duration: Number(item.duration) > 0 ? Number(item.duration) : undefined
      });
    }
    const author = asRecord(tweet.author);
    const screenName = typeof author.screen_name === 'string' ? author.screen_name : status.user;
    const text = typeof tweet.text === 'string' ? tweet.text : '';
    return {
      items,
      title: text.slice(0, 200),
      text,
      creator: `@${screenName}`,
      author: typeof author.name === 'string' ? author.name : screenName
    };
  }

  return undefined;
}

async function resolveTwitterSecondary(
  status: { user: string; id: string }
): Promise<TwitterResolvedMedia | undefined> {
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
    return {
      items,
      title: text.slice(0, 200),
      text,
      creator: `@${screenName}`,
      author: typeof secondary.user_name === 'string' ? secondary.user_name : screenName
    };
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

/**
 * Cache de publicações resolvidas (10 min): repetir o mesmo link de
 * Threads, X/Twitter ou Drive devolve a resposta pronta sem consultar
 * a origem de novo. A resposta guardada lembra a base pública usada
 * para montar os links de /storage/ e é reescrita para a base do
 * pedido atual. Só sucessos são guardados.
 */
const btchDownloadCache = new TtlCache<{ baseUrl: string; response: Record<string, unknown> }>(10 * 60 * 1000, 200, 8 * 1024 * 1024, estimatedByteSize);
const inflightBtch = new Map<string, Promise<Record<string, unknown>>>();

/** Invalida o cache destas plataformas (ex.: testes). */
export function clearBtchDownloadCache(): void {
  btchDownloadCache.clear();
}

function rewriteBaseUrl(
  entry: { baseUrl: string; response: Record<string, unknown> },
  baseUrl: string
): Record<string, unknown> {
  if (entry.baseUrl === baseUrl) return structuredClone(entry.response);
  const text = JSON.stringify(entry.response);
  const rewritten = entry.baseUrl
    ? text.split(entry.baseUrl).join(baseUrl)
    : text.split('"/storage/').join(`"${baseUrl}/storage/`);
  return JSON.parse(rewritten) as Record<string, unknown>;
}

class BtchDownloaderService implements IBtchDownloaderService {
  /**
   * Entrega do Threads no mesmo contrato dos demais downloads:
   * arquivo em /storage/ (nunca URL crua da rede de mídia), mensagem,
   * mediaType e metadados reais. Campos antigos são mantidos, mas
   * apontando para o mesmo link padrão.
   */
  private async deliverThreads(
    items: NormalizedMediaItem[],
    type: BtchMediaKind,
    baseUrl: string,
    extra: { title?: string; creator?: string }
  ): Promise<Record<string, unknown>> {
    const filtered = filterMediaKind(items, type, 'Threads');
    const storedItems = await Promise.all(filtered.slice(0, 20).map(async item => {
      const stored = await storageService.registerRemote(
        item.url,
        item.type,
        item.type === 'video' ? 'mp4' : item.type === 'gif' ? 'gif' : 'jpg'
      );
      return { ...item, url: storageService.signedUrl(baseUrl, stored.filename) };
    }));
    const first = storedItems[0];
    const images = storedItems.filter(item => item.type !== 'video').map(item => item.url);
    const metadata = cleanMetadata({ title: extra.title, author: extra.creator });
    return {
      status: true,
      success: true,
      message: first.type === 'video'
        ? 'link do vídeo pronto para baixar!'
        : first.type === 'gif'
          ? 'gif baixado com sucesso!'
          : 'imagem baixada com sucesso!',
      type: first.type,
      mediaType: first.type,
      downloadUrl: first.url,
      download: first.url,
      ...(first.type === 'video' ? { video: first.url } : { image: first.url }),
      images,
      total: storedItems.length,
      media: storedItems,
      url: storedItems.map(item => ({ type: item.type, url: item.url, thumbnail: item.thumbnail })),
      thumbnail: first.thumbnail,
      title: extra.title,
      creator: extra.creator,
      metadata
    };
  }

  /**
   * Confere que o arquivo de vídeo abre de verdade antes de
   * entregar sucesso: a URL crua da rede de mídia já voltou
   * expirada/recusada e a prévia mostrava mídia que não abria, com
   * o player desabilitado. Sem prova, erro simples — nunca sucesso
   * quebrado.
   */
  private async assertVideoPlayable(url: string): Promise<void> {
    const probe = async (method: 'HEAD' | 'GET') => {
      const response = await fetchSafeUrl(url, {
        method,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          Accept: 'video/mp4,*/*',
          ...(method === 'GET' ? { Range: 'bytes=0-0' } : {})
        },
        signal: AbortSignal.timeout(5_000)
      });
      const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
      await response.body?.cancel().catch(() => undefined);
      return { status: response.status, contentType };
    };
    try {
      let result = await probe('HEAD');
      if ([403, 405, 501].includes(result.status)) result = await probe('GET');
      const playable = (result.status === 200 || result.status === 206)
        && !result.contentType.includes('text/html');
      if (!playable) {
        throw new WarningError('Não foi possível obter o vídeo desta publicação agora. Tente novamente.', 502);
      }
    } catch (error) {
      if (error instanceof WarningError) throw error;
      throw new WarningError('Não foi possível obter o vídeo desta publicação agora. Tente novamente.', 502);
    }
  }

  /**
   * Entrega do X/Twitter no mesmo contrato dos demais downloads:
   * link assinado daqui (nunca URL crua da rede de mídia, que pode
   * expirar ou ser recusada na prévia), mensagem, mediaType,
   * metadados reais e todas as fotos em `images`/`media`. Vídeo só
   * sai depois da prova de que o arquivo abre.
   */
  private async deliverTwitter(
    resolved: TwitterResolvedMedia,
    type: BtchMediaKind,
    baseUrl: string
  ): Promise<Record<string, unknown>> {
    const filtered = filterMediaKind(resolved.items, type, 'Twitter/X');
    await Promise.all(filtered
      .filter(item => item.type === 'video' || (item.type === 'gif' && /\.mp4(?:[?#]|$)/i.test(item.url)))
      .map(item => this.assertVideoPlayable(item.url)));
    const storedItems = await Promise.all(filtered.slice(0, 20).map(async item => {
      const stored = await storageService.registerRemote(
        item.url,
        item.type,
        item.type === 'video' ? 'mp4' : item.type === 'gif' ? 'gif' : 'jpg'
      );
      // Gif da publicação vem como vídeo curto MP4: na lista de
      // mídias ele entra como vídeo, para tocar na prévia em vez de
      // virar imagem quebrada.
      const displayType = item.type === 'gif' && /\.mp4(?:[?#]|$)/i.test(item.url)
        ? 'video' as const
        : item.type;
      return { ...item, type: displayType, url: storageService.signedUrl(baseUrl, stored.filename) };
    }));
    const first = storedItems[0];
    const images = storedItems.filter(item => item.type !== 'video').map(item => item.url);
    const thumbnail = first.thumbnail ?? (first.type !== 'video' ? first.url : undefined);
    const metadata = cleanMetadata({
      title: resolved.text || resolved.title,
      author: resolved.author || resolved.creator,
      thumbnail,
      duration: first.duration
    });
    return {
      status: true,
      success: true,
      message: first.type === 'video'
        ? 'link do vídeo pronto para baixar!'
        : images.length > 1
          ? 'álbum baixado com sucesso!'
          : first.type === 'gif'
            ? 'gif baixado com sucesso!'
            : 'imagem baixada com sucesso!',
      type: first.type,
      mediaType: first.type,
      downloadUrl: first.url,
      download: first.url,
      ...(first.type === 'video' ? { video: first.url } : { image: first.url }),
      images,
      total: storedItems.length,
      media: storedItems,
      url: storedItems.map(item => ({ type: item.type, url: item.url, thumbnail: item.thumbnail })),
      thumbnail: thumbnail ?? null,
      title: resolved.title,
      text: resolved.text,
      creator: resolved.creator,
      author: resolved.author,
      metadata
    };
  }

  /**
   * Entrega do Drive: mídia (vídeo, áudio, imagem, gif) vira link
   * assinado daqui, como os demais downloads, para tocar/mostrar no
   * player próprio; documento e planilha mantêm o link de download
   * direto e são apresentados limpos, sem prévia incorporada.
   */
  private async deliverDrive(
    normalized: Record<string, unknown>,
    baseUrl: string,
    alreadyProbed = false
  ): Promise<Record<string, unknown>> {
    const mediaType = normalized.mediaType as DriveFileKind | undefined;
    const downloadUrl = asHttpUrl(normalized.downloadUrl);
    if (!mediaType || mediaType === 'file' || !downloadUrl) return normalized;
    const filename = typeof normalized.filename === 'string' ? normalized.filename : '';
    const extension = filename.split('.').pop()?.toLowerCase();
    // Mídia só sai com o arquivo provado: endereço que responde
    // página (confirmação, login) viraria prévia quebrada com
    // sucesso na resposta.
    const probe = alreadyProbed ? { ok: true } : await probeDriveFile(downloadUrl);
    if (!probe.ok) {
      throw new WarningError(
        'Não foi possível obter o arquivo agora. Confira se ele está compartilhado como "qualquer pessoa com o link" e tente novamente.',
        502
      );
    }
    const stored = await storageService.registerRemote(downloadUrl, mediaType, extension);
    const signed = storageService.signedUrl(baseUrl, stored.filename);
    const data = asRecord(normalized.data);
    return {
      ...normalized,
      downloadUrl: signed,
      previewUrl: signed,
      download: signed,
      url: signed,
      data: { ...data, downloadUrl: signed, previewUrl: signed }
    };
  }

  async download(
    platform: BtchDownloadPlatform,
    rawUrl: string | undefined | null,
    type: BtchMediaKind = 'auto',
    baseUrl: string = ''
  ): Promise<Record<string, unknown>> {
    const downloader = DOWNLOADERS[platform];
    const url = validateSafeUrl(rawUrl, { platform: downloader.platform, fieldName: 'url' });
    const cacheKey = hashParams(['btch', platform, type, canonicalMediaUrl(url)]);
    const cached = btchDownloadCache.get(cacheKey);
    if (cached) return rewriteBaseUrl(cached, baseUrl);
    // Pedidos iguais simultâneos compartilham uma única resolução.
    const shared = await shareInflight(inflightBtch, cacheKey, async () => {
      const response = await this.downloadInner(platform, url, type, baseUrl);
      btchDownloadCache.set(cacheKey, { baseUrl, response: structuredClone(response) });
      return response;
    });
    const nowCached = btchDownloadCache.get(cacheKey);
    return nowCached ? rewriteBaseUrl(nowCached, baseUrl) : shared;
  }

  private async downloadInner(
    platform: BtchDownloadPlatform,
    url: string,
    type: BtchMediaKind,
    baseUrl: string
  ): Promise<Record<string, unknown>> {
    const downloader = DOWNLOADERS[platform];

    // Drive: o link natural de compartilhamento resolve direto,
    // sem provedor — arquivo comum, documento nativo e documento
    // nativo no formato de arquivo. O provedor secundário é só a
    // reserva quando a resolução direta não reconhece o arquivo.
    let driveDirectError: unknown;
    if (platform === 'google-drive') {
      try {
        return this.deliverDrive(normalizeDriveResponse(await resolveDriveFileDirect(url), url), baseUrl, true);
      } catch (error) {
        if (error instanceof WarningError && error.statusCode === 422 && isDriveFolderUrl(url)) {
          throw error;
        }
        driveDirectError = error;
        Logger.warning('Resolução direta do Drive falhou; usando provedor secundário.', 'Provedor');
      }
    }

    // Threads: a página pública é lida em paralelo com a instância
    // própria de resolução (quando configurada, ela entrega o
    // carrossel completo e a melhor variante com som). Se ela
    // falhar, a página pública já está pronta — foto em tamanho
    // real ou fluxo de vídeo, com texto e autor — sem esperar o
    // provedor secundário, que já demorou até o tempo limite e já
    // devolveu só a miniatura da capa.
    let threadsMismatch: Error | undefined;
    if (platform === 'threads') {
      let externalResolutionFailed = false;
      const publicController = new AbortController();
      const publicPromise = fetchThreadsPublic(url, publicController.signal);
      void publicPromise.catch(() => undefined);
      if (cobaltService.isConfigured()) {
        try {
          const result = await cobaltService.resolve(url, { downloadMode: 'auto' });
          if (result.status === 'redirect' || result.status === 'tunnel') {
            const isVideo = /\.mp4(?:[?#]|$)/i.test(result.filename || result.url);
            const items: NormalizedMediaItem[] = [{
              type: isVideo ? 'video' : 'image',
              url: result.url,
              hasAudio: isVideo ? true : undefined
            }];
            const delivered = await this.deliverThreads(items, type, baseUrl, {});
            publicController.abort();
            return delivered;
          }
          if (result.status === 'picker') {
            const items = result.picker.map(item => ({
              type: item.type === 'photo' ? 'image' as const : item.type === 'gif' ? 'gif' as const : 'video' as const,
              url: item.url,
              thumbnail: item.thumb
            }));
            const delivered = await this.deliverThreads(items, type, baseUrl, {});
            publicController.abort();
            return delivered;
          }
        } catch (error) {
          if (error instanceof WarningError && error.statusCode === 422) {
            publicController.abort();
            throw error;
          }
          externalResolutionFailed = true;
          Logger.warning('Resolução externa do Threads falhou; usando a página pública.', 'Provedor');
        }
      }
      const publicMedia = await publicPromise.catch(() => undefined);
      if (publicMedia && publicMedia.items.length > 0) {
        try {
          return await this.deliverThreads(publicMedia.items, type, baseUrl, {
            title: publicMedia.title,
            creator: publicMedia.creator
          });
        } catch (error) {
          // Tipo pedido diferente do que a página expõe pode ser
          // carrossel com a outra mídia: o provedor ainda tenta, e
          // o erro de tipo só responde se ele também não resolver.
          if (!(error instanceof WarningError && error.statusCode === 422)) throw error;
          // A resolução principal já tentou o carrossel completo e
          // falhou: o tipo confirmado pela página responde direto,
          // sem esperar o provedor secundário.
          if (externalResolutionFailed) throw error;
          threadsMismatch = error;
        }
      } else if (publicMedia?.declaredVideoWithoutStream && type === 'image') {
        if (externalResolutionFailed) throw mediaTypeMismatch('video');
        threadsMismatch = mediaTypeMismatch('video');
      }
    }

    // X/Twitter: a resolução pública devolve texto, autor e todas as
    // mídias; o provedor secundário só entra se ela falhar (ele já
    // devolveu sucesso vazio para publicação com fotos).
    if (platform === 'twitter') {
      const resolved = await resolveTwitterPublic(url);
      if (resolved) return this.deliverTwitter(resolved, type, baseUrl);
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
          throw new DangerError('O download demorou demais. Tente novamente.', 504);
        }
        throw error;
      } finally {
        if (timeoutId) clearTimeout(timeoutId);
      }

      if (providerFailure(response)) {
        throw new DangerError(
          platform === 'google-drive'
            ? 'Não foi possível obter o arquivo. Confira se ele está compartilhado como "qualquer pessoa com o link".'
            : `Não foi possível obter a mídia de ${downloader.label}. Confira se a publicação é pública e contém mídia.`,
          502
        );
      }

      const clean = sanitizeResponse(response);
      if (platform === 'threads') {
        const normalized = normalizeThreadsResponse(clean, type);
        const items = (normalized.media as NormalizedMediaItem[] | undefined) ?? [];
        return this.deliverThreads(items, type, baseUrl, {
          title: typeof normalized.title === 'string' ? normalized.title : undefined,
          creator: typeof normalized.creator === 'string' ? normalized.creator : undefined
        });
      }
      if (platform === 'google-drive') {
        return this.deliverDrive(normalizeDriveResponse(clean, url), baseUrl);
      }
      const normalized = normalizeTwitterResponse(clean, 'auto');
      return this.deliverTwitter({
        items: (normalized.media as NormalizedMediaItem[] | undefined) ?? [],
        title: typeof normalized.title === 'string' ? normalized.title : undefined,
        creator: typeof normalized.creator === 'string' ? normalized.creator : undefined
      }, type, baseUrl);
    } catch (error) {
      if (error instanceof InvalidParameterError) throw error;

      // Drive: provedor também falhou. Arquivo não público é
      // resposta definitiva e acionável: ela vale mais que o erro
      // genérico do provedor.
      if (platform === 'google-drive'
        && driveDirectError instanceof WarningError
        && driveDirectError.statusCode === 422) {
        throw driveDirectError;
      }

      // A página pública confirmou a mídia, só não é do tipo
      // pedido, e o provedor não resolveu: o erro de tipo (422) é
      // a resposta certa, não a falha genérica do provedor.
      if (platform === 'threads' && threadsMismatch) throw threadsMismatch;

      if (error instanceof DangerError || error instanceof WarningError) throw error;

      Logger.error(`Falha em ${downloader.label}: ${error instanceof Error ? error.message : 'erro desconhecido'}`, 'Provedor');
      throw new DangerError('Não foi possível baixar esta mídia agora. Tente novamente ou use outro link público.', 502);
    }
  }
}

export const btchDownloaderService = new BtchDownloaderService();
