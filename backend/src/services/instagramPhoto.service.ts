import { DangerError, WarningError } from '@errors/index';
import { Logger } from '@utils/logger';
import { readTextWithLimit } from '@utils/responseLimit.util';
import type { ResolvedMedia } from '@interface/IDownload';
import { fetchSafeUrl } from '@utils/urlSecurity.util';

const MAX_PAGE_BYTES = 2 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 10_000;

const EMBED_HEADERS: Record<string, string> = {
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7',
  'Accept-Language': 'en-GB,en;q=0.9',
  'Cache-Control': 'max-age=0',
  Dnt: '1',
  Priority: 'u=0, i',
  'Sec-Ch-Ua': 'Chromium";v="124", "Google Chrome";v="124", "Not-A.Brand";v="99',
  'Sec-Ch-Ua-Mobile': '?0',
  'Sec-Ch-Ua-Platform': 'macOS',
  'Sec-Fetch-Dest': 'document',
  'Sec-Fetch-Mode': 'navigate',
  'Sec-Fetch-Site': 'none',
  'Sec-Fetch-User': '?1',
  'Upgrade-Insecure-Requests': '1',
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
};

/**
 * Busca o host e o caminho fixos de uma URL de plataforma a partir de um
 * trecho validado (shortcode). O host nunca vem do usuário, então não há
 * SSRF por aqui; redirects não são seguidos.
 */
async function fetchFixedUrl(url: string, headers: Record<string, string>): Promise<string> {
  let response: Response;
  try {
    response = await fetchSafeUrl(url, {
      headers,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
    }, { platform: 'instagram', maxRedirects: 0 });
  } catch (error: any) {
    if (error instanceof Error && error.name === 'TimeoutError') {
      throw new DangerError('Não foi possível obter a foto deste post agora. Tente novamente.', 504);
    }
    throw new WarningError('Não foi possível obter a foto deste post agora. Tente novamente.', 502);
  }

  if (!response.ok) {
    throw new WarningError('Não foi possível obter a foto deste post agora. Tente novamente.', 502);
  }

  return readTextWithLimit(response, MAX_PAGE_BYTES);
}

export function extractShortcode(url: string): string | undefined {
  // O link copiado do aplicativo pode trazer o usuário antes do tipo
  // (instagram.com/usuario/p/codigo).
  const match = url.match(/instagram\.com\/(?:[A-Za-z0-9._]+\/)?(?:p|reel|reels|tv)\/([A-Za-z0-9_-]{1,30})/i);
  return match?.[1];
}

export interface InstagramPostMetadata {
  title?: string;
  author?: string;
  thumbnail?: string;
}

function unescapeHtmlEntities(value: string): string {
  return value.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
}

/**
 * Extrai a URL da foto de um post a partir da página de incorporação:
 * prefere a imagem em tamanho original que corresponde ao id da mídia
 * (via oEmbed), e usa a miniatura do oEmbed como último recurso.
 */
export function pickPhotoUrl(embedHtml: string, mediaId?: string): string | undefined {
  const candidates = new Map<string, { full: boolean; matchesId: boolean }>();
  const pattern = /https:\/\/[a-z0-9-]+\.cdninstagram\.com\/[^"\\\s]*?\.jpg[^"\\\s]*/gi;

  for (const match of embedHtml.matchAll(pattern)) {
    const url = unescapeHtmlEntities(match[0]);
    if (/profile_pic|150x150|s150x150/i.test(url)) continue;
    if (!/cdninstagram\.com\/v\/t51/i.test(url)) continue;
    const cacheKey = /ig_cache_key=([A-Za-z0-9%+/=]+)/i.exec(url)?.[1];
    const decodedKey = cacheKey ? decodeURIComponent(cacheKey) : '';
    const matchesId = Boolean(mediaId && decodedKey === mediaId);
    const full = !/s\d+x\d+/i.test(url);
    const previous = candidates.get(url);
    if (!previous || (matchesId && !previous.matchesId) || (full && !previous.full && matchesId === previous.matchesId)) {
      candidates.set(url, { full, matchesId });
    }
  }

  const sorted = [...candidates.entries()].sort((a, b) => {
    if (a[1].matchesId !== b[1].matchesId) return a[1].matchesId ? -1 : 1;
    if (a[1].full !== b[1].full) return a[1].full ? -1 : 1;
    return 0;
  });

  return sorted[0]?.[0];
}

/**
 * Foto de post do Instagram sem login: o extrator de vídeo não cobre
 * fotos, então a página de incorporação + oEmbed público resolvem.
 */
/** Metadados recentes por código: a mesma publicação é consultada
 * mais de uma vez no mesmo pedido (foto, álbum e título). */
const metadataCache = new Map<string, { expiresAt: number; value: Promise<InstagramPostMetadata> }>();

class InstagramPhotoService {
  async resolvePhoto(url: string): Promise<ResolvedMedia> {
    const shortcode = extractShortcode(url);
    if (!shortcode) {
      throw new WarningError('Informe o link de uma publicação do Instagram.', 400);
    }

    // oEmbed (metadados), página de incorporação (foto em tamanho
    // real) e a rota pública da foto grande são independentes:
    // buscar em paralelo corta idas e voltas, em vez de esperar uma
    // para começar a outra. A página de incorporação nem sempre traz
    // a foto (às vezes vem só a casca de login) e a miniatura do
    // oEmbed é recortada em 640×640; a rota da foto grande entrega
    // a imagem em 1080 no formato da publicação.
    const [oembed, embedHtml, largeUrl] = await Promise.all([
      this.fetchOEmbed(shortcode),
      fetchFixedUrl(
        `https://www.instagram.com/p/${shortcode}/embed/captioned/`,
        EMBED_HEADERS
      ).catch(() => {
        Logger.warning('Página de incorporação do Instagram falhou.', 'InstagramPhoto');
        return undefined;
      }),
      this.fetchLargePhotoUrl(shortcode)
    ]);
    const mediaId = oembed.mediaId ? Buffer.from(oembed.mediaId, 'utf8').toString('base64') : undefined;
    const photoUrl = embedHtml ? pickPhotoUrl(embedHtml, mediaId) : undefined;

    const directUrl = photoUrl ?? largeUrl ?? oembed.thumbnailUrl;
    if (!directUrl) {
      throw new WarningError('Não foi possível obter a foto deste post do Instagram.', 502);
    }

    return {
      mediaType: 'image',
      directUrl,
      suggestedExt: 'jpg',
      metadata: {
        title: oembed.title,
        duration: 0,
        author: oembed.author,
        thumbnail: oembed.thumbnailUrl ?? directUrl
      }
    };
  }

  /**
   * Título, autor e capa reais da publicação, sem resolver a mídia.
   * Usado também quando outra resolução entrega o arquivo, para a
   * resposta não sair com título genérico.
   */
  async getPostMetadata(url: string): Promise<InstagramPostMetadata> {
    const shortcode = extractShortcode(url);
    if (!shortcode) return {};
    const cached = metadataCache.get(shortcode);
    if (cached && cached.expiresAt > Date.now()) return cached.value;
    const value = this.fetchOEmbed(shortcode).then(oembed => ({
      title: oembed.title,
      author: oembed.author,
      thumbnail: oembed.thumbnailUrl
    }));
    if (metadataCache.size >= 200) metadataCache.clear();
    metadataCache.set(shortcode, { expiresAt: Date.now() + 5 * 60 * 1000, value });
    return value;
  }

  /**
   * Foto grande pela rota pública da publicação: responde com um
   * redirecionamento para a imagem na rede de mídia. Só o destino
   * validado dessa rede é aceito; qualquer outra resposta (login,
   * bloqueio) devolve undefined e os demais caminhos assumem.
   */
  private async fetchLargePhotoUrl(shortcode: string): Promise<string | undefined> {
    try {
      const response = await fetchSafeUrl(
        `https://www.instagram.com/p/${shortcode}/media/?size=l`,
        {
          headers: { 'User-Agent': EMBED_HEADERS['User-Agent'], Accept: 'image/*' },
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
        },
        { platform: 'instagram', maxRedirects: 0 }
      );
      const location = response.headers.get('location');
      await response.body?.cancel().catch(() => undefined);
      if (!location || ![301, 302, 303, 307, 308].includes(response.status)) return undefined;
      const parsed = new URL(location);
      const host = parsed.hostname.toLowerCase();
      if (parsed.protocol !== 'https:' || !(host === 'cdninstagram.com' || host.endsWith('.cdninstagram.com'))) {
        return undefined;
      }
      if (!/\.jpe?g$/i.test(parsed.pathname)) return undefined;
      return parsed.toString();
    } catch {
      return undefined;
    }
  }

  /**
   * Imagens de um álbum/carrossel a partir dos códigos de cada item,
   * na ordem recebida. Cada item é resolvido pela sua página pública;
   * itens que falharem são omitidos (nunca inventados).
   */
  async resolveAlbumPhotos(codes: string[]): Promise<string[]> {
    // Concorrência limitada: álbum de 20 itens não dispara 40 buscas
    // simultâneas contra a origem.
    const limited = codes.slice(0, 20);
    const results: Array<string | undefined> = new Array(limited.length);
    let nextIndex = 0;
    await Promise.all(Array.from({ length: Math.min(4, limited.length) }, async () => {
      while (nextIndex < limited.length) {
        const index = nextIndex++;
        try {
          const resolved = await this.resolvePhoto(`https://www.instagram.com/p/${limited[index]}/`);
          results[index] = resolved.directUrl;
        } catch {
          results[index] = undefined;
        }
      }
    }));
    return results.filter((url): url is string => Boolean(url));
  }

  private async fetchOEmbed(shortcode: string): Promise<{
    mediaId?: string;
    thumbnailUrl?: string;
    title?: string;
    author?: string;
  }> {
    try {
      const text = await fetchFixedUrl(
        `https://i.instagram.com/api/v1/oembed/?url=${encodeURIComponent(`https://www.instagram.com/p/${shortcode}/`)}`,
        { 'User-Agent': EMBED_HEADERS['User-Agent'], Accept: 'application/json' }
      );
      const data = JSON.parse(text) as Record<string, unknown>;
      const mediaId = typeof data.media_id === 'string' ? data.media_id.split('_')[0] : undefined;
      return {
        mediaId,
        thumbnailUrl: typeof data.thumbnail_url === 'string' ? data.thumbnail_url : undefined,
        title: typeof data.title === 'string' ? data.title.slice(0, 200) : undefined,
        author: typeof data.author_name === 'string' ? data.author_name : undefined
      };
    } catch (error) {
      Logger.warning('oEmbed do Instagram falhou.', 'InstagramPhoto');
      return {};
    }
  }
}

export const instagramPhotoService = new InstagramPhotoService();
