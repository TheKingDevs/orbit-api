import { DangerError, WarningError } from '@errors/index';
import { markCacheHit } from '@utils/cacheHit.util';
import { Logger } from '@utils/logger';
import { readTextWithLimit } from '@utils/responseLimit.util';
import { fetchSafeUrl, validateSafeUrl } from '@utils/urlSecurity.util';
import type { ResolvedMedia } from '@interface/IDownload';
import { TtlCache, canonicalMediaUrl, shareInflight, estimatedByteSize } from '@utils/ttlCache.util';

const MAX_PAGE_BYTES = 10 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 5;

// CDN de entrega dos vídeos de template. Qualquer outra origem é rejeitada.
const CDN_HOST_REGEX = /^(?:[a-z0-9-]+\.)*(?:capcutcdn-us\.com|capcutvod\.com|tiktokcdn\.com|capcutcdn\.com)$/i;

const PAGE_HEADERS: Record<string, string> = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
  'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8'
};

function unescapeJsonString(raw: string): string {
  try {
    return JSON.parse(`"${raw}"`) as string;
  } catch {
    return raw.replace(/\\u002F/g, '/').replace(/\\\//g, '/');
  }
}

function unescapeHtmlEntities(value: string): string {
  return value.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
}

/**
 * Extrai o vídeo do template a partir da página pública: o JSON embutido
 * traz `videoUrl` no CDN; `og:video` é o segundo seletor. O ID do
 * template tem 18–20 dígitos e é sempre tratado como string.
 */
export function extractCapCutMedia(html: string): {
  videoUrl?: string;
  thumbnail?: string;
  title?: string;
  duration?: number;
  author?: string;
} {
  const videoPatterns = [
    /"videoUrl"\s*:\s*"((?:\\.|[^"\\])*)"/,
    /"previewVideoUrl"\s*:\s*"((?:\\.|[^"\\])*)"/,
    /<meta[^>]+property="og:video:secure_url"[^>]+content="([^"]+)"/i,
    /<meta[^>]+property="og:video"[^>]+content="([^"]+)"/i,
    /<meta[^>]+property="og:video:url"[^>]+content="([^"]+)"/i
  ];

  let videoUrl: string | undefined;
  for (const pattern of videoPatterns) {
    const match = html.match(pattern);
    if (match?.[1]) {
      const candidate = unescapeHtmlEntities(unescapeJsonString(match[1]));
      if (/^https:\/\//i.test(candidate)) {
        videoUrl = candidate;
        break;
      }
    }
  }

  const coverMatch = html.match(/"coverUrl"\s*:\s*"((?:\\.|[^"\\])*)"/)
    || html.match(/<meta[^>]+property="og:image"[^>]+content="([^"]+)"/i);
  const titleMatch = html.match(/<meta[^>]+property="og:title"[^>]+content="([^"]+)"/i);

  // Duração e autor reais do JSON embutido, quando declarados
  // (duration em milissegundos nas páginas conhecidas).
  const durationMatch = html.match(/"(?:duration|videoDuration|durationMs)"\s*:\s*(\d{3,})/);
  const durationRaw = durationMatch ? Number(durationMatch[1]) : 0;
  const duration = durationRaw > 0
    ? Math.round(durationRaw > 10_000 ? durationRaw / 1000 : durationRaw)
    : undefined;
  const authorMatch = html.match(/"(?:nickname|userName|authorName|creatorName)"\s*:\s*"((?:\\.|[^"\\])*)"/);
  const author = authorMatch?.[1]
    ? unescapeHtmlEntities(unescapeJsonString(authorMatch[1])).trim().slice(0, 100) || undefined
    : undefined;

  return {
    videoUrl,
    thumbnail: coverMatch?.[1] ? unescapeHtmlEntities(unescapeJsonString(coverMatch[1])) : undefined,
    title: titleMatch?.[1] ? unescapeHtmlEntities(titleMatch[1]).slice(0, 200) : undefined,
    duration,
    author
  };
}

/**
 * Download do vídeo de um template público do CapCut a partir da página
 * do template, sem chave e sem conta. Segue redirects manualmente e
 * revalida cada destino contra os domínios do CapCut.
 */
/**
 * Cache de templates resolvidos (10 min) e pedidos simultâneos
 * compartilhados: repetir o mesmo template não relê a página.
 */
const capcutCache = new TtlCache<ResolvedMedia>(10 * 60 * 1000, 200, 4 * 1024 * 1024, estimatedByteSize);
const inflightCapcut = new Map<string, Promise<ResolvedMedia>>();

/** Invalida o cache de templates (ex.: testes). */
export function clearCapCutCache(): void {
  capcutCache.clear();
}

class CapCutService {
  async resolveTemplate(rawUrl: string): Promise<ResolvedMedia> {
    const startUrl = validateSafeUrl(rawUrl, { platform: 'capcut', fieldName: 'url' });
    const cacheKey = canonicalMediaUrl(startUrl);
    const cached = capcutCache.get(cacheKey);
    if (cached) { markCacheHit(); return { ...cached, cached: true }; }
    return shareInflight(inflightCapcut, cacheKey, async () => {
      const resolved = await this.resolveTemplateInner(startUrl);
      capcutCache.set(cacheKey, resolved);
      return resolved;
    });
  }

  private async resolveTemplateInner(startUrl: string): Promise<ResolvedMedia> {
    const html = await this.fetchPage(startUrl);

    const media = extractCapCutMedia(html);
    if (!media.videoUrl) {
      throw new WarningError('Não foi possível obter o vídeo deste template do CapCut.', 502);
    }

    const videoUrl = validateSafeUrl(media.videoUrl, { fieldName: 'videoUrl' });
    const host = new URL(videoUrl).hostname.toLowerCase();
    if (!CDN_HOST_REGEX.test(host)) {
      Logger.warning('URL de vídeo do CapCut fora do CDN esperado.', 'CapCut');
      throw new WarningError('Não foi possível obter o vídeo deste template do CapCut.', 502);
    }

    return {
      mediaType: 'video',
      directUrl: videoUrl,
      suggestedExt: 'mp4',
      metadata: {
        title: media.title,
        duration: media.duration,
        author: media.author,
        thumbnail: media.thumbnail
      }
    };
  }

  private async fetchPage(startUrl: string): Promise<string> {
    let currentUrl = startUrl;

    for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
      let response: Response;
      try {
        // Busca segura com DNS fixado: fetch direto seguiria DNS
        // rebinding para endereço interno mesmo com host validado.
        response = await fetchSafeUrl(currentUrl, {
          headers: PAGE_HEADERS,
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
        }, { platform: 'capcut', maxRedirects: 0 });
      } catch (error: any) {
        if (error instanceof Error && error.name === 'TimeoutError') {
          throw new DangerError('Não foi possível obter o vídeo deste template agora. Tente novamente.', 504);
        }
        throw new WarningError('Não foi possível obter o vídeo deste template agora. Tente novamente.', 502);
      }

      const location = [301, 302, 303, 307, 308].includes(response.status)
        ? response.headers.get('location')
        : null;
      if (!location) {
        if (!response.ok) {
          throw new WarningError('Não foi possível obter o vídeo deste template agora. Tente novamente.', 502);
        }
        return readTextWithLimit(response, MAX_PAGE_BYTES);
      }

      await response.body?.cancel().catch(() => undefined);
      if (redirects >= MAX_REDIRECTS) {
        throw new WarningError('Não foi possível obter o vídeo deste template. Confira o link.', 502);
      }
      // Cada destino é revalidado contra os domínios do CapCut.
      currentUrl = validateSafeUrl(new URL(location, currentUrl).toString(), { platform: 'capcut', fieldName: 'url' });
    }

    throw new WarningError('Não foi possível obter o vídeo deste template. Confira o link.', 502);
  }
}

export const capCutService = new CapCutService();
