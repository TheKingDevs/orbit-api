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
 * Identificador da foto nos formatos que apontam direto para ela:
 * photo/?fbid=, photo.php?fbid= e /<página>/photos/[a.<álbum>/]<id>.
 * Só número entra: é o que vira endereço de leitura abaixo, sem
 * deixar texto livre do link montar caminho novo.
 */
export function facebookPhotoId(url: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (!/(?:^|\.)facebook\.com$/i.test(parsed.hostname)) return undefined;
  const path = parsed.pathname.replace(/\/+$/, '');
  if (/^\/(?:photo|photo\.php)$/i.test(path)) {
    const fbid = parsed.searchParams.get('fbid') ?? '';
    return /^\d{5,}$/.test(fbid) ? fbid : undefined;
  }
  const photos = path.match(/^\/[^/]+\/photos\/(?:a\.\d+\/)?(\d{5,})$/i)
    ?? path.match(/^\/photos\/(\d{5,})$/i);
  return photos?.[1];
}

/** Link que por si só aponta para uma foto (não para a publicação). */
export function isFacebookPhotoUrl(url: string): boolean {
  return facebookPhotoId(url) !== undefined;
}

export interface FacebookPublicAttempt {
  url: string;
  /** preview: leitura como prévia de link; mobile: navegador móvel. */
  reader: 'preview' | 'mobile';
}

/**
 * Endereços de leitura pública da mesma publicação, na ordem.
 *
 * Medido num link público real: photo/?fbid= (e photo.php, e o
 * formato /photos/) redireciona para a página de login em qualquer
 * leitura, sem metadado algum — era por isso que a foto falhava e
 * o link da publicação funcionava. O mesmo identificador no
 * endereço móvel básico (mbasic.../photo.php?fbid=), lido como
 * prévia de link, responde a página da foto com og:image no
 * tamanho da publicação, legenda e autor. Ele vai primeiro nesse
 * formato; os demais endereços continuam como reserva.
 */
export function facebookPublicAttempts(url: string): FacebookPublicAttempt[] {
  const attempts: FacebookPublicAttempt[] = [];
  const photoId = facebookPhotoId(url);
  if (photoId) {
    attempts.push({
      url: `https://mbasic.facebook.com/photo.php?fbid=${photoId}`,
      reader: 'preview'
    });
  } else {
    // Publicação antiga por permalink: com os dois identificadores
    // numéricos, o endereço móvel básico lê a mesma publicação.
    try {
      const parsed = new URL(url);
      const storyFbid = parsed.searchParams.get('story_fbid') ?? '';
      const ownerId = parsed.searchParams.get('id') ?? '';
      if (/^\/(?:permalink|story)\.php$/i.test(parsed.pathname)
        && /^\d{5,}$/.test(storyFbid) && /^\d{5,}$/.test(ownerId)) {
        attempts.push({
          url: `https://mbasic.facebook.com/permalink.php?story_fbid=${storyFbid}&id=${ownerId}`,
          reader: 'preview'
        });
      }
    } catch { /* endereço já validado antes */ }
  }
  attempts.push({ url, reader: 'preview' });
  try {
    const parsed = new URL(url);
    if (/^(?:www\.)?facebook\.com$/i.test(parsed.hostname)) {
      parsed.hostname = 'm.facebook.com';
      attempts.push({ url: parsed.toString(), reader: 'mobile' });
    }
  } catch { /* endereço já validado antes */ }
  return attempts;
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
  let author = declaredTitle && imageAlt && declaredTitle === imageAlt
    ? declaredTitle.slice(0, 200)
    : undefined;
  let title = (description && description !== declaredTitle
    ? description
    : author
      ? undefined
      : declaredTitle)?.slice(0, 500);
  // Na página da foto pelo endereço móvel básico (medido), a
  // descrição é a frase genérica "<autor> adicionou uma nova
  // foto." e og:title junta "<autor> - <legenda>". A frase
  // genérica não é título: autor e legenda reais saem da junção,
  // e sem legenda o título fica vazio em vez de inventado.
  const genericPhoto = description?.match(
    /^(.+?)\s+(?:adicionou uma nova foto|added a new photo|agregó una foto nueva)\.?$/i
  );
  if (genericPhoto && declaredTitle) {
    const name = genericPhoto[1].trim();
    if (declaredTitle === name) {
      author = name.slice(0, 200);
      title = undefined;
    } else if (declaredTitle.startsWith(`${name} - `)) {
      author = name.slice(0, 200);
      title = declaredTitle.slice(name.length + 3).trim().slice(0, 500) || undefined;
    }
  }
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
