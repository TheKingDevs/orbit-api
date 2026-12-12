/**
 * Leitura da página pública de um pin: extrai a mídia do pin principal
 * (não dos relacionados, que também aparecem na página).
 *
 * A página traz o objeto do pin em `"pins":{"<id>":{...}}`, com
 * `images.orig` (imagem original, que pode ser um .gif animado) e
 * `videos.video_list` (quando o pin é animado/vídeo, a animação é
 * entregue como MP4). Sem esse objeto, cai para as meta tags
 * og:image/og:video, aceitando qualquer ordem de atributos.
 */

export interface PinterestPinMedia {
  /** Imagem original do pin (capa, no caso de pin animado). */
  imageUrl?: string;
  /** GIF animado original, quando o pin guarda um arquivo .gif. */
  gifUrl?: string;
  /** MP4 da animação/vídeo do pin, quando existe. */
  videoUrl?: string;
  /** Duração do vídeo em segundos, quando declarada. */
  videoDuration?: number;
  title?: string;
  /**
   * Verdadeiro quando os dados vieram do objeto do pin na página (e não
   * só das meta tags): só então a ausência de vídeo/gif é certeza para
   * responder erro de tipo incompatível. A página varia por requisição
   * e a variante sem o objeto só traz a capa.
   */
  confirmed: boolean;
}

function extractBalancedObject(html: string, start: number): string | undefined {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < html.length; i += 1) {
    const char = html[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return html.slice(start, i + 1);
    }
  }
  return undefined;
}

function metaContent(html: string, property: string): string | undefined {
  const escaped = property.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = html.match(new RegExp(`<meta[^>]*property="${escaped}"[^>]*content="([^"]+)"`, 'i'))
    ?? html.match(new RegExp(`<meta[^>]*content="([^"]+)"[^>]*property="${escaped}"`, 'i'));
  return match?.[1]?.replace(/&amp;/g, '&');
}

function upgradeImageUrl(url: string): string {
  return url
    .replace(/\/(?:236x|474x|564x|736x)\//g, '/originals/')
    .replace(/\\/g, '');
}

function pickVideoUrl(videoList: Record<string, any>): { url?: string; duration?: number } {
  const entries = Object.entries(videoList)
    .filter(([, value]) => value && typeof value.url === 'string' && /^https:\/\//i.test(value.url));
  // MP4 progressivo primeiro (é o arquivo, não lista de reprodução);
  // entre eles, o de maior largura sem passar de 720.
  const mp4 = entries
    .filter(([, value]) => /\.mp4(?:[?#]|$)/i.test(value.url))
    .sort((a, b) => {
      const widthA = Number(a[1].width) || 0;
      const widthB = Number(b[1].width) || 0;
      const score = (width: number) => (width > 720 ? 720 - (width - 720) : width);
      return score(widthB) - score(widthA);
    });
  const chosen = mp4[0]?.[1] ?? entries[0]?.[1];
  if (!chosen) return {};
  const durationMs = Number(chosen.duration);
  return {
    url: String(chosen.url).replace(/\\/g, ''),
    duration: Number.isFinite(durationMs) && durationMs > 0 ? Math.round(durationMs / 1000) : undefined
  };
}

export function parsePinterestPin(html: string): PinterestPinMedia {
  const result: PinterestPinMedia = { confirmed: false };

  const pinsMatch = html.match(/"pins":\{"\d+":\{/);
  if (pinsMatch?.index !== undefined) {
    const objectStart = pinsMatch.index + pinsMatch[0].length - 1;
    const objectText = extractBalancedObject(html, objectStart);
    if (objectText) {
      try {
        const pin = JSON.parse(objectText) as Record<string, any>;
        result.confirmed = true;
        const orig = pin.images?.orig?.url ?? pin.images?.originals?.url;
        if (typeof orig === 'string' && /^https:\/\//i.test(orig)) {
          if (/\.gif(?:[?#]|$)/i.test(orig)) result.gifUrl = orig;
          else result.imageUrl = orig;
        }
        const videoList = pin.videos?.video_list;
        if (videoList && typeof videoList === 'object') {
          const video = pickVideoUrl(videoList);
          result.videoUrl = video.url;
          result.videoDuration = video.duration;
        }
        if (typeof pin.title === 'string' && pin.title.trim()) {
          result.title = pin.title.trim().slice(0, 200);
        }
      } catch {
        // Objeto ilegível: as meta tags abaixo assumem.
      }
    }
  }

  if (!result.imageUrl && !result.gifUrl) {
    const ogImage = metaContent(html, 'og:image') ?? metaContent(html, 'twitter:image:src');
    if (ogImage && /^https:\/\//i.test(ogImage)) {
      const upgraded = upgradeImageUrl(ogImage);
      if (/\.gif(?:[?#]|$)/i.test(upgraded)) result.gifUrl = upgraded;
      else result.imageUrl = upgraded;
    }
  }
  if (!result.videoUrl) {
    const ogVideo = metaContent(html, 'og:video') ?? metaContent(html, 'og:video:secure_url');
    if (ogVideo && /^https:\/\//i.test(ogVideo)) result.videoUrl = ogVideo.replace(/\\/g, '');
  }
  if (!result.title) {
    const ogTitle = metaContent(html, 'og:title');
    if (ogTitle) result.title = ogTitle.slice(0, 200);
  }

  return result;
}
