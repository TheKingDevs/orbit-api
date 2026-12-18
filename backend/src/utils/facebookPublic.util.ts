/**
 * Leitura pública de uma publicação do Facebook: a página expõe
 * metadados de compartilhamento (og:image/og:video/og:title) mesmo
 * sem login, quando lida como os serviços que montam a prévia do
 * link. É a reserva quando a resolução externa e o extrator local
 * falham — foto pública sai da og:image e publicação de vídeo é
 * reconhecida pela og:video, para o erro de tipo ser o certo.
 *
 * Medido numa foto pública nova: og:type veio "video.other" mesmo
 * sendo foto, sem og:video. O tipo declarado sozinho não prova
 * vídeo; quem prova é o fluxo (og:video) ou o formato do link
 * (reel, watch, share/v). og:title era o nome do autor e a legenda
 * estava em og:description.
 */
export interface FacebookPublicMedia {
  imageUrl?: string;
  videoUrl?: string;
  /** og:type declara vídeo mesmo quando o fluxo não vem na página. */
  isVideo?: boolean;
  /** Há fluxo de vídeo de verdade na página (og:video). */
  hasVideoStream?: boolean;
  title?: string;
  author?: string;
  canonicalUrl?: string;
}

function decodeEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/\\u002F/gi, '/')
    .replace(/\\\//g, '/');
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
      const value = decodeEntities(match[1]).trim();
      if (value) return value;
    }
  }
  return undefined;
}

/**
 * Mídia da página só entra vinda da rede de mídia da plataforma.
 * A página de login expõe o logotipo genérico como og:image:
 * entregar isso como foto da publicação seria dado falso.
 */
function mediaUrl(value: string | undefined): string | undefined {
  if (!value || !/^https:\/\//i.test(value)) return undefined;
  try {
    const parsed = new URL(value);
    const host = parsed.hostname.toLowerCase();
    if (!(host === 'fbcdn.net' || host.endsWith('.fbcdn.net'))) return undefined;
    if (parsed.pathname.includes('/rsrc.php/')) return undefined;
    return value;
  } catch {
    return undefined;
  }
}

/** Link que por si só aponta para vídeo (reel, watch, share/v). */
export function isFacebookVideoUrl(url: string): boolean {
  return /(?:^|[/.])fb\.watch\//i.test(url)
    || /facebook\.com\/(?:share\/[vr]\/|reel\/|watch(?:\/|\?)|[^/]+\/videos(?:\/|\?))/i.test(url);
}

/**
 * A imagem de compartilhamento vem recortada para a prévia
 * (ctp=p600x600 medido); sem esse parâmetro a mesma URL assinada
 * entrega a foto no tamanho da publicação (1241×1280 medido).
 */
function fullSizeImageUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const parsed = new URL(value);
    if (/^p\d+x\d+$/i.test(parsed.searchParams.get('ctp') ?? '')) {
      parsed.searchParams.delete('ctp');
      return parsed.toString();
    }
    return value;
  } catch {
    return value;
  }
}

export function parseFacebookPublicPage(html: string): FacebookPublicMedia {
  const imageUrl = fullSizeImageUrl(mediaUrl(metaContent(html, 'og:image') ?? metaContent(html, 'twitter:image')));
  const videoUrl = mediaUrl(
    metaContent(html, 'og:video:secure_url')
    ?? metaContent(html, 'og:video:url')
    ?? metaContent(html, 'og:video')
    ?? metaContent(html, 'twitter:player:stream')
  );
  const rawTitle = metaContent(html, 'og:title');
  const description = metaContent(html, 'og:description') ?? metaContent(html, 'twitter:description');
  const imageAlt = metaContent(html, 'og:image:alt');
  // Título genérico da página de login/bloqueio não é dado da publicação.
  const declaredTitle = rawTitle && !/^(facebook|log in|entrar|login)/i.test(rawTitle)
    ? rawTitle
    : undefined;
  // Na foto, og:title e og:image:alt trazem o nome do autor e a
  // legenda fica na descrição. Sem essa igualdade, o título é o
  // título mesmo (ex.: vídeo de página).
  const author = declaredTitle && imageAlt && declaredTitle === imageAlt
    ? declaredTitle.slice(0, 200)
    : undefined;
  const title = (description && description !== declaredTitle
    ? description
    : author
      ? undefined
      : declaredTitle)?.slice(0, 500);
  const ogType = metaContent(html, 'og:type') ?? '';
  const canonicalUrl = metaContent(html, 'og:url');
  return {
    imageUrl,
    videoUrl,
    title,
    author,
    canonicalUrl: canonicalUrl && /^https:\/\//i.test(canonicalUrl) ? canonicalUrl : undefined,
    hasVideoStream: Boolean(videoUrl),
    isVideo: /video/i.test(ogType) || Boolean(videoUrl)
  };
}
