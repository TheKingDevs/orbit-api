/**
 * Leitura pública de uma publicação do Facebook: a página expõe
 * metadados de compartilhamento (og:image/og:video/og:title) mesmo
 * sem login. É a reserva quando a resolução externa e o extrator
 * local falham — foto pública sai da og:image e publicação de vídeo
 * é reconhecida pela og:video, para o erro de tipo ser o certo.
 */
export interface FacebookPublicMedia {
  imageUrl?: string;
  videoUrl?: string;
  /** og:type declara vídeo mesmo quando o fluxo não vem na página. */
  isVideo?: boolean;
  title?: string;
  author?: string;
}

function decodeEntities(value: string): string {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\\u002F/gi, '/')
    .replace(/\\\//g, '/');
}

function metaContent(html: string, property: string): string | undefined {
  const patterns = [
    new RegExp(`<meta[^>]+property=["']${property}["'][^>]+content=["']([^"']+)["']`, 'i'),
    new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+property=["']${property}["']`, 'i'),
    new RegExp(`<meta[^>]+name=["']${property}["'][^>]+content=["']([^"']+)["']`, 'i')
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

function httpsUrl(value: string | undefined): string | undefined {
  return value && /^https:\/\//i.test(value) ? value : undefined;
}

export function parseFacebookPublicPage(html: string): FacebookPublicMedia {
  const imageUrl = httpsUrl(metaContent(html, 'og:image') ?? metaContent(html, 'twitter:image'));
  const videoUrl = httpsUrl(
    metaContent(html, 'og:video:secure_url')
    ?? metaContent(html, 'og:video:url')
    ?? metaContent(html, 'og:video')
    ?? metaContent(html, 'twitter:player:stream')
  );
  const rawTitle = metaContent(html, 'og:title');
  // Título genérico da página de login/bloqueio não é dado da publicação.
  const title = rawTitle && !/^(facebook|log in|entrar|login)/i.test(rawTitle)
    ? rawTitle.slice(0, 200)
    : undefined;
  const ogType = metaContent(html, 'og:type') ?? '';
  return { imageUrl, videoUrl, title, isVideo: /video/i.test(ogType) || Boolean(videoUrl) };
}
