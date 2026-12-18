import { Logger } from '@utils/logger';
import { markCacheHit } from '@utils/cacheHit.util';
import { providerTimeoutMs } from '@utils/timeout.util';
import { InFlightDedupe, TtlCache, estimatedByteSize } from '@utils/ttlCache.util';
import { readTextWithLimit } from '@utils/responseLimit.util';

// Busca repetida em poucos minutos é a mesma lista: cache de 5 min
// (antes 1 min) e dedupe de buscas idênticas simultâneas. O cache
// guarda a lista completa do termo (sem idioma nem limite na chave):
// buscar com qualquer limite, em qualquer versão, aquece o play e
// vice-versa — uma consulta só para o mesmo nome.
const SEARCH_MAX_ITEMS = 50;
const searchCache = new TtlCache<YouTubeSearchItem[]>(5 * 60 * 1000, 200, 4 * 1024 * 1024, estimatedByteSize);
const searchInFlight = new InFlightDedupe<YouTubeSearchItem[]>();

/** Invalida o cache de busca (ex.: testes ou mudança de comportamento). */
export function clearYoutubeSearchCache(): void {
  searchCache.clear();
}

/**
 * Item de busca enxuto, num idioma só: a v1 responde em português e
 * a v2 em inglês. Antes cada item trazia os campos nos dois idiomas
 * e a lista vinha triplicada (resultados/data/results) — 55-88 KB
 * por busca para a mesma informação.
 */
export interface YouTubeSearchItem {
  tipo?: 'video';
  type?: 'video';
  id: string;
  url: string;
  titulo?: string;
  title?: string;
  descricao?: string;
  description?: string;
  duracao?: string;
  duration?: string;
  segundos?: number;
  seconds?: number;
  views: number;
  publicado?: string;
  published?: string;
  canal?: string;
  channel?: string;
  canalUrl?: string;
  channelUrl?: string;
  thumbnail: string;
}

export interface YouTubeSearchResponse {
  success: true;
  status: number;
  cached?: boolean;
  query: string;
  total: number;
  data: YouTubeSearchItem[];
}

export type YouTubeSearchLanguage = 'pt' | 'en';

const YT_INITIAL_DATA_RE = /var ytInitialData\s*=\s*(\{.+?\});\s*(?:var|window\[|<\/script>)/s;
const YT_INITIAL_DATA_ALT_RE = /ytInitialData"\]\s*=\s*(\{.+?\});/s;

function asText(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (!value || typeof value !== 'object') return '';
  const obj = value as Record<string, unknown>;
  if (typeof obj.simpleText === 'string') return obj.simpleText.trim();
  if (Array.isArray(obj.runs)) {
    return obj.runs
      .map((run) => (run && typeof run === 'object' && typeof (run as any).text === 'string' ? (run as any).text : ''))
      .join('')
      .trim();
  }
  return '';
}

function parseDurationToSeconds(value: string): number {
  const parts = value.trim().split(':').map((p) => Number(p));
  if (!parts.length || parts.some((p) => !Number.isFinite(p) || p < 0)) return 0;
  return parts.reduce((total, part) => total * 60 + part, 0);
}

function parseViewCount(value: string): number {
  const normalized = value.toLowerCase().replace(/\u00a0/g, ' ').trim();
  if (!normalized) return 0;
  const match = normalized.match(/([\d.,]+)\s*([kmbmil]*)/i);
  if (!match) {
    const digits = normalized.replace(/[^\d]/g, '');
    return digits ? Number(digits) : 0;
  }
  const num = Number(match[1].replace(/\./g, '').replace(',', '.'));
  if (!Number.isFinite(num)) return 0;
  const suffix = (match[2] || '').toLowerCase();
  const mult = suffix.startsWith('b') ? 1_000_000_000
    : suffix.startsWith('k') ? 1_000
    : suffix.includes('mi') && !suffix.includes('mil') ? 1_000_000
    : suffix.startsWith('mil') ? 1_000
    : suffix.startsWith('m') ? 1_000_000
    : 1;
  return Math.round(num * mult);
}

function pickThumbnail(thumbnails: unknown, videoId: string): { thumbnail: string; thumbnails: string[] } {
  const list = Array.isArray(thumbnails)
    ? thumbnails
        .map((t) => (t && typeof t === 'object' && typeof (t as any).url === 'string' ? String((t as any).url) : ''))
        .filter(Boolean)
        .map((u) => (u.startsWith('//') ? `https:${u}` : u))
    : [];
  const fallback = `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
  const thumbnail = list[list.length - 1] || fallback;
  return { thumbnail, thumbnails: list.length ? list : [fallback] };
}

function extractVideoRenderer(item: unknown): YouTubeSearchItem | null {
  if (!item || typeof item !== 'object') return null;
  const obj = item as Record<string, unknown>;
  const vr = obj.videoRenderer;
  if (!vr || typeof vr !== 'object') return null;
  const v = vr as Record<string, unknown>;

  const videoId = typeof v.videoId === 'string' ? v.videoId : '';
  if (!/^[A-Za-z0-9_-]{1,20}$/.test(videoId)) return null;

  const title = asText(v.title);
  const description = asText(v.detailedMetadataSnippets?.[0] && typeof v.detailedMetadataSnippets?.[0] === 'object'
    ? (v.detailedMetadataSnippets as any[])[0]?.snippetText
    : v.descriptionSnippet);
  const duration = asText(v.lengthText);
  const segundos = parseDurationToSeconds(duration);
  const viewText = asText(v.viewCountText);
  const views = parseViewCount(viewText);
  const published = asText(v.publishedTimeText);
  const badges = Array.isArray(v.badges) ? v.badges : [];
  const overlayBadges = Array.isArray((v.thumbnailOverlays as any)) ? (v.thumbnailOverlays as any[]) : [];
  const isLive = badges.some((b: any) => /live|ao vivo/i.test(asText(b?.metadataBadgeRenderer?.label) || JSON.stringify(b)))
    || overlayBadges.some((o: any) => /live|ao vivo/i.test(asText(o?.thumbnailOverlayTimeStatusRenderer?.text) || JSON.stringify(o)))
    || /ao vivo|live/i.test(published) || /assistindo/i.test(viewText);
  const channel = asText(v.ownerText) || asText(v.longBylineText) || asText(v.shortBylineText);
  const channelRuns = (v.ownerText as any)?.runs ?? (v.longBylineText as any)?.runs ?? (v.shortBylineText as any)?.runs;
  const channelPath = Array.isArray(channelRuns) && channelRuns[0]?.navigationEndpoint?.browseEndpoint?.canonicalBaseUrl;
  const channelUrl = typeof channelPath === 'string' && channelPath.startsWith('/') && !channelPath.startsWith('//')
    ? `https://www.youtube.com${channelPath}`
    : Array.isArray(channelRuns) && typeof channelRuns[0]?.navigationEndpoint?.commandMetadata?.webCommandMetadata?.url === 'string'
      ? `https://www.youtube.com${channelRuns[0].navigationEndpoint.commandMetadata.webCommandMetadata.url}`
      : '';
  const { thumbnail, thumbnails } = pickThumbnail((v.thumbnail as any)?.thumbnails, videoId);
  const url = `https://www.youtube.com/watch?v=${videoId}`;

  void thumbnails;
  return {
    tipo: 'video',
    id: videoId,
    url,
    titulo: title,
    descricao: description,
    duracao: duration,
    segundos,
    views,
    publicado: published,
    canal: channel,
    canalUrl: channelUrl,
    thumbnail
  };
}

function collectVideoRenderers(
  root: unknown,
  out: YouTubeSearchItem[],
  seen: Set<string>,
  depth = 0,
  maxOut = Number.POSITIVE_INFINITY
): void {
  // Para de varrer a árvore assim que já tem vídeos suficientes:
  // a página inteira tem muito mais nós do que o limite pedido.
  if (!root || depth > 12 || out.length >= maxOut) return;
  if (Array.isArray(root)) {
    for (const item of root) {
      collectVideoRenderers(item, out, seen, depth + 1, maxOut);
      if (out.length >= maxOut) return;
    }
    return;
  }
  if (typeof root !== 'object') return;
  const obj = root as Record<string, unknown>;
  if (obj.videoRenderer) {
    const vr = (obj.videoRenderer as any);
    const badges = Array.isArray(vr?.badges) ? vr.badges : [];
    const overlays = Array.isArray(vr?.thumbnailOverlays) ? vr.thumbnailOverlays : [];
    const live = badges.some((b: any) => /live|ao vivo/i.test(asText(b?.metadataBadgeRenderer?.label)))
      || overlays.some((o: any) => /live|ao vivo/i.test(asText(o?.thumbnailOverlayTimeStatusRenderer?.text)));
    if (!live) {
      const video = extractVideoRenderer(obj);
      if (video && !seen.has(video.id)) {
        seen.add(video.id);
        out.push(video);
      }
    }
  }
  for (const value of Object.values(obj)) {
    if (value && typeof value === 'object') collectVideoRenderers(value, out, seen, depth + 1, maxOut);
    if (out.length >= maxOut) return;
  }
}

function extractYtInitialData(html: string): unknown {
  for (const re of [YT_INITIAL_DATA_RE, YT_INITIAL_DATA_ALT_RE]) {
    const m = html.match(re);
    if (m?.[1]) {
      try {
        return JSON.parse(m[1]);
      } catch {
        // continue
      }
    }
  }
  // Fallback: find "ytInitialData" = {...}; by brace balancing
  const marker = 'var ytInitialData = ';
  const idx = html.indexOf(marker);
  if (idx >= 0) {
    const start = html.indexOf('{', idx + marker.length);
    if (start >= 0) {
      let depthCount = 0;
      let inStr = false;
      let esc = false;
      for (let i = start; i < html.length; i++) {
        const ch = html[i];
        if (inStr) {
          if (esc) esc = false;
          else if (ch === '\\') esc = true;
          else if (ch === '"') inStr = false;
          continue;
        }
        if (ch === '"') { inStr = true; continue; }
        if (ch === '{') depthCount++;
        else if (ch === '}') {
          depthCount--;
          if (depthCount === 0) {
            try { return JSON.parse(html.slice(start, i + 1)); } catch { break; }
          }
        }
      }
    }
  }
  return null;
}

function localizeItem(item: YouTubeSearchItem, language: YouTubeSearchLanguage): YouTubeSearchItem {
  if (language === 'pt') return item;
  return {
    type: 'video',
    id: item.id,
    url: item.url,
    title: item.titulo,
    description: item.descricao,
    duration: item.duracao,
    seconds: item.segundos,
    views: item.views,
    published: item.publicado,
    channel: item.canal,
    channelUrl: item.canalUrl,
    thumbnail: item.thumbnail
  };
}

const SEARCH_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

function toResponse(
  q: string,
  items: YouTubeSearchItem[],
  limit: number,
  language: YouTubeSearchLanguage,
  cached = false
): YouTubeSearchResponse {
  const data = items
    .slice(0, Math.max(1, Math.min(limit, SEARCH_MAX_ITEMS)))
    .map(item => localizeItem(item, language));
  return {
    success: true,
    status: 200,
    ...(cached ? { cached: true } : {}),
    query: q,
    total: data.length,
    data
  };
}

function normalizeQuery(query: string): string {
  return query.trim().replace(/\s+/g, ' ').slice(0, 200);
}

/**
 * Guarda no mesmo cache uma lista vinda da fonte alternativa da
 * busca: quem buscou aquece o play (e a próxima busca) mesmo quando
 * a resposta não veio do caminho direto. Não sobrescreve lista já
 * guardada e nunca guarda lista vazia.
 */
export function rememberYoutubeSearch(query: string, items: YouTubeSearchItem[]): void {
  const q = normalizeQuery(query);
  if (!q || items.length === 0) return;
  const key = q.toLowerCase();
  if (searchCache.get(key)) return;
  const clean = items
    .filter(item => item && (item.id || item.url))
    .slice(0, SEARCH_MAX_ITEMS);
  if (clean.length > 0) searchCache.set(key, clean);
}

/**
 * Caminho leve: a mesma consulta que a página de resultados faz por
 * dentro, devolvendo só os dados da busca em JSON — sem baixar e
 * varrer a página HTML inteira (megabytes) a cada busca.
 */
async function searchViaDataApi(q: string, limit: number, timeoutMs: number): Promise<YouTubeSearchItem[]> {
  const res = await fetch('https://www.youtube.com/youtubei/v1/search?prettyPrint=false', {
    method: 'POST',
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': SEARCH_USER_AGENT,
      'Accept-Language': 'pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7'
    },
    body: JSON.stringify({
      context: {
        client: {
          clientName: 'WEB',
          clientVersion: '2.20250101.00.00',
          hl: 'pt',
          gl: 'BR'
        }
      },
      query: q,
      // Filtro "somente vídeos" da própria busca.
      params: 'EgIQAQ=='
    })
  });
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    throw new Error(`Busca de vídeos respondeu ${res.status}`);
  }
  const text = await readTextWithLimit(res, 4 * 1024 * 1024);
  const data: unknown = JSON.parse(text);
  const out: YouTubeSearchItem[] = [];
  collectVideoRenderers(data, out, new Set<string>(), 0, Math.max(1, Math.min(limit, 50)));
  if (out.length === 0) throw new Error('Busca de vídeos sem resultados no caminho leve.');
  return out;
}

/** Reserva: página de resultados completa, como antes. */
async function searchViaResultsPage(q: string, limit: number, timeoutMs: number): Promise<YouTubeSearchItem[]> {
  const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(q)}&hl=pt&gl=BR`;
  const res = await fetch(url, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      'User-Agent': SEARCH_USER_AGENT,
      'Accept-Language': 'pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7',
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
    }
  });
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    throw new Error(`YouTube search returned ${res.status}`);
  }
  const html = await readTextWithLimit(res, 10 * 1024 * 1024);
  const data = extractYtInitialData(html);
  if (!data) throw new Error('Não foi possível extrair dados da busca do YouTube.');
  const out: YouTubeSearchItem[] = [];
  collectVideoRenderers(data, out, new Set<string>(), 0, Math.max(1, Math.min(limit, 50)));
  return out;
}

export async function youtubeSearchDirect(
  query: string,
  limit = 20,
  language: YouTubeSearchLanguage = 'pt'
): Promise<YouTubeSearchResponse> {
  const q = normalizeQuery(query);
  if (!q) {
    return { success: true, status: 200, query: q, total: 0, data: [] };
  }

  const cacheKey = q.toLowerCase();
  const cached = searchCache.get(cacheKey);
  if (cached) { markCacheHit(); return toResponse(q, cached, limit, language, true); }

  // A lista completa é coletada uma vez (o custo é a consulta, não a
  // leitura dos itens) e cada pedido corta no seu limite/idioma:
  // busca v1, v2 e play compartilham a mesma consulta e o mesmo cache.
  const items = await searchInFlight.run(cacheKey, async () => {
    const timeout = Math.max(1500, Math.min(providerTimeoutMs(), 8000));
    let found: YouTubeSearchItem[];
    try {
      found = await searchViaDataApi(q, SEARCH_MAX_ITEMS, Math.min(timeout, 4000));
    } catch (error: any) {
      // Caminho leve indisponível ou sem resultado: a página completa
      // continua sendo a reserva, com o prazo cheio.
      Logger.warning(`Busca leve de vídeos falhou (${error?.message || error}); usando a página de resultados.`, 'YouTubeSearch');
      try {
        found = await searchViaResultsPage(q, SEARCH_MAX_ITEMS, timeout);
      } catch (fallbackError: any) {
        Logger.warning(`Busca direta YouTube falhou: ${fallbackError?.message || fallbackError}`, 'YouTubeSearch');
        throw fallbackError;
      }
    }
    // Só resultados válidos entram no cache; erro nunca é cacheado.
    if (found.length > 0) searchCache.set(cacheKey, found);
    return found;
  });
  return toResponse(q, items, limit, language);
}

export const youtubeService = {
  search: youtubeSearchDirect,
};
