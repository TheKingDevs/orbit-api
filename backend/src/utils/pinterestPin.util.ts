/**
 * Leitura da página pública de um pin: extrai a mídia do pin principal
 * (não dos relacionados, que também aparecem na página).
 *
 * Formatos conhecidos da página:
 * 1. Atual: os dados do pin vêm num objeto embutido com `images_orig`,
 *    `seoTitle`, `videos` (pin de vídeo comum) e `storyPinData.pages`
 *    (pin em páginas: cada página tem bloco de imagem ou de vídeo; a
 *    animação/vídeo vem em `videoDataV2`, muitas vezes só como lista
 *    de reprodução HLS). O resumo estruturado da página também traz
 *    o MP4 progressivo do vídeo quando ele existe.
 * 2. Antigo: objeto `"pins":{"<id>":{...}}`, com `images.orig` (imagem
 *    original, que pode ser um .gif animado) e `videos.video_list`.
 * 3. Sem objeto do pin: meta tags og:image/og:video, em qualquer
 *    ordem de atributos. Nesse caso a ausência de vídeo/gif não é
 *    certeza (a página varia por requisição), então `confirmed`
 *    fica falso e quem chama não responde erro de tipo.
 */

export interface PinterestPinMedia {
  /** Imagem original do pin (capa, no caso de pin animado). */
  imageUrl?: string;
  /** Todas as imagens de um pin em páginas (álbum), na ordem. */
  imageUrls?: string[];
  /** GIF animado original, quando o pin guarda um arquivo .gif. */
  gifUrl?: string;
  /** Vídeo do pin: MP4 progressivo quando existe, senão a lista HLS. */
  videoUrl?: string;
  /** Verdadeiro quando videoUrl é lista de reprodução (HLS), não arquivo. */
  videoIsHls?: boolean;
  /** Duração do vídeo em segundos, quando declarada. */
  videoDuration?: number;
  title?: string;
  /** Autor real do pin, quando declarado na página. */
  author?: string;
  /**
   * Verdadeiro quando os dados vieram do objeto do pin na página (e não
   * só das meta tags): só então a ausência de vídeo/gif é certeza para
   * responder erro de tipo incompatível.
   */
  confirmed: boolean;
  /** Verdadeiro quando a página veio bloqueada por login (sem dados do pin). */
  authGated?: boolean;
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
    .replace(/\/(?:236x|474x|564x|736x|750x|1200x)\//g, '/originals/')
    .replace(/\\/g, '');
}

function cleanUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const url = value.replace(/\\/g, '').trim();
  return /^https:\/\//i.test(url) ? url : undefined;
}

interface VideoChoice {
  url?: string;
  isHls?: boolean;
  duration?: number;
}

/**
 * Escolhe o vídeo de uma lista de variantes: MP4 progressivo primeiro
 * (é o arquivo, não lista de reprodução), no maior tamanho sem passar
 * de 720 no lado menor; sem MP4, a lista HLS (quem chama baixa e
 * monta o arquivo, nunca entrega a lista como se fosse o vídeo).
 */
function pickVideoFromList(videoList: Record<string, any>): VideoChoice {
  const entries = Object.values(videoList)
    .filter((value: any) => value && cleanUrl(value.url))
    .map((value: any) => ({
      url: cleanUrl(value.url) as string,
      width: Number(value.width) || 0,
      height: Number(value.height) || 0,
      durationMs: Number(value.duration) || 0
    }));
  if (entries.length === 0) return {};

  const shortSide = (entry: { width: number; height: number }) =>
    entry.width > 0 && entry.height > 0 ? Math.min(entry.width, entry.height) : Math.max(entry.width, entry.height);
  const score = (entry: { width: number; height: number }) => {
    const side = shortSide(entry);
    return side > 720 ? 720 - (side - 720) : side;
  };

  const mp4 = entries
    .filter(entry => /\.mp4(?:[?#]|$)/i.test(entry.url))
    .sort((a, b) => score(b) - score(a));
  const chosen = mp4[0] ?? entries.sort((a, b) => score(b) - score(a))[0];
  return {
    url: chosen.url,
    isHls: /\.m3u8(?:[?#]|$)/i.test(chosen.url),
    duration: chosen.durationMs > 0 ? Math.round(chosen.durationMs / 1000) : undefined
  };
}

/** Junta as variantes de todas as listas de um bloco de vídeo. */
function pickVideoFromBlock(block: any): VideoChoice {
  const lists = [
    block?.videoDataV2?.videoList720P,
    block?.videoDataV2?.videoList,
    block?.videoDataV2?.videoListMobile,
    block?.videoDataV2?.v_hlsv4_video_list,
    block?.video_list,
    block?.videoList
  ].filter(list => list && typeof list === 'object');

  const merged: Record<string, any> = {};
  lists.forEach((list, listIndex) => {
    for (const [key, value] of Object.entries(list)) {
      merged[`${listIndex}:${key}`] = value;
    }
  });
  return pickVideoFromList(merged);
}

function applyImage(result: PinterestPinMedia, url: string | undefined): void {
  if (!url) return;
  if (/\.gif(?:[?#]|$)/i.test(url)) {
    result.gifUrl = result.gifUrl ?? url;
  } else if (!result.imageUrl) {
    result.imageUrl = url;
  }
}

function applyVideo(result: PinterestPinMedia, choice: VideoChoice): void {
  if (!choice.url) return;
  // MP4 progressivo ganha de lista HLS já registrada; o contrário não.
  if (result.videoUrl && result.videoIsHls && !choice.isHls) {
    result.videoUrl = choice.url;
    result.videoIsHls = false;
  } else if (!result.videoUrl) {
    result.videoUrl = choice.url;
    result.videoIsHls = choice.isHls;
  }
  if (choice.duration && !result.videoDuration) result.videoDuration = choice.duration;
}

/** Dados do pin no formato atual (objeto embutido da página). */
function parseCurrentPinObject(html: string, result: PinterestPinMedia): boolean {
  const marker = '"v3GetPinQueryv2":{"__typename":"PinResponse","data":{';
  let searchFrom = 0;
  for (;;) {
    const index = html.indexOf(marker, searchFrom);
    if (index === -1) return false;
    const objectStart = index + marker.length - 1;
    const objectText = extractBalancedObject(html, objectStart);
    searchFrom = index + marker.length;
    if (!objectText) continue;
    let pin: Record<string, any>;
    try {
      pin = JSON.parse(objectText) as Record<string, any>;
    } catch {
      continue;
    }
    if (!pin || typeof pin !== 'object' || !('entityId' in pin || 'images_orig' in pin || 'storyPinData' in pin)) {
      continue;
    }

    result.confirmed = true;
    applyImage(result, cleanUrl(pin.images_orig?.url));
    if (typeof pin.seoTitle === 'string' && pin.seoTitle.trim()) {
      result.title = pin.seoTitle.trim().slice(0, 200);
    }
    const author = pin.pinner?.username ?? pin.board?.owner?.username ?? pin.creator?.username;
    if (typeof author === 'string' && author.trim()) result.author = author.trim().slice(0, 100);

    // Pin de vídeo comum: variantes em `videos`.
    if (pin.videos && typeof pin.videos === 'object') {
      applyVideo(result, pickVideoFromBlock(pin.videos));
    }

    // Pin em páginas: cada página traz bloco de imagem ou de vídeo.
    const pages = pin.storyPinData?.pages;
    if (Array.isArray(pages)) {
      const pageImages: string[] = [];
      for (const page of pages) {
        const blocks = Array.isArray(page?.blocks) ? page.blocks : [];
        for (const block of blocks) {
          if (!block || typeof block !== 'object') continue;
          const blockImage = cleanUrl(block.images_orig?.url)
            ?? (cleanUrl(block.images_750x?.url) ? upgradeImageUrl(cleanUrl(block.images_750x.url) as string) : undefined)
            ?? (cleanUrl(block.images_736x?.url) ? upgradeImageUrl(cleanUrl(block.images_736x.url) as string) : undefined);
          if (blockImage && !/\.gif(?:[?#]|$)/i.test(blockImage)) pageImages.push(blockImage);
          applyImage(result, blockImage);
          applyVideo(result, pickVideoFromBlock(block));
        }
      }
      const uniqueImages = [...new Set(pageImages)];
      if (uniqueImages.length > 1) result.imageUrls = uniqueImages;
    }
    return true;
  }
}

/** Resumo estruturado da página: MP4 progressivo do vídeo do pin. */
function parseStructuredVideo(html: string, result: PinterestPinMedia): void {
  const match = html.match(/"@type":"VideoObject"[\s\S]{0,4000}?"contentUrl":"(https:[^"]+\.mp4)"/);
  const url = cleanUrl(match?.[1]);
  if (!url) return;
  result.confirmed = true;
  applyVideo(result, { url, isHls: false });
  const duration = html.match(/"@type":"VideoObject"[\s\S]{0,4000}?"duration":"PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?"/);
  if (duration && !result.videoDuration) {
    const seconds = Number(duration[1] || 0) * 3600 + Number(duration[2] || 0) * 60 + Number(duration[3] || 0);
    if (seconds > 0) result.videoDuration = seconds;
  }
}

/** Formato antigo: `"pins":{"<id>":{...}}`. */
function parseLegacyPinObject(html: string, result: PinterestPinMedia): boolean {
  const pinsMatch = html.match(/"pins":\{"\d+":\{/);
  if (pinsMatch?.index === undefined) return false;
  const objectStart = pinsMatch.index + pinsMatch[0].length - 1;
  const objectText = extractBalancedObject(html, objectStart);
  if (!objectText) return false;
  try {
    const pin = JSON.parse(objectText) as Record<string, any>;
    result.confirmed = true;
    applyImage(result, cleanUrl(pin.images?.orig?.url ?? pin.images?.originals?.url));
    if (pin.videos?.video_list && typeof pin.videos.video_list === 'object') {
      applyVideo(result, pickVideoFromList(pin.videos.video_list));
    }
    if (typeof pin.title === 'string' && pin.title.trim() && !result.title) {
      result.title = pin.title.trim().slice(0, 200);
    }
    const legacyAuthor = pin.pinner?.username ?? pin.board?.owner?.username;
    if (typeof legacyAuthor === 'string' && legacyAuthor.trim() && !result.author) {
      result.author = legacyAuthor.trim().slice(0, 100);
    }
    return true;
  } catch {
    return false;
  }
}

export function parsePinterestPin(html: string): PinterestPinMedia {
  const result: PinterestPinMedia = { confirmed: false };
  // Página bloqueada por login: repetir a leitura devolve o mesmo
  // bloqueio — quem chama vai direto para a próxima fonte.
  if (html.includes('AuthGateBlocked')) result.authGated = true;

  parseCurrentPinObject(html, result);
  parseStructuredVideo(html, result);
  if (!result.confirmed) parseLegacyPinObject(html, result);

  if (!result.imageUrl && !result.gifUrl) {
    const ogImage = metaContent(html, 'og:image') ?? metaContent(html, 'twitter:image:src');
    if (ogImage && /^https:\/\//i.test(ogImage)) {
      applyImage(result, upgradeImageUrl(ogImage));
    }
  }
  if (!result.videoUrl) {
    const ogVideo = metaContent(html, 'og:video') ?? metaContent(html, 'og:video:secure_url');
    if (ogVideo && /^https:\/\//i.test(ogVideo)) {
      applyVideo(result, { url: ogVideo.replace(/\\/g, ''), isHls: /\.m3u8(?:[?#]|$)/i.test(ogVideo) });
    }
  }
  if (!result.title) {
    const ogTitle = metaContent(html, 'og:title');
    if (ogTitle) result.title = ogTitle.slice(0, 200);
  }

  return result;
}

/** Id numérico do pin numa URL completa; undefined em link curto. */
export function extractPinterestPinId(url: string): string | undefined {
  return url.match(/\/pin\/(\d{5,})/)?.[1];
}

function isPinimgUrl(url: string | undefined): url is string {
  if (!url) return false;
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === 'pinimg.com' || host.endsWith('.pinimg.com');
  } catch {
    return false;
  }
}

/** Coleta variantes de vídeo de listas aninhadas (formatos variam). */
function collectVideoVariants(value: unknown, out: Record<string, any>, depth = 0): void {
  if (!value || typeof value !== 'object' || depth > 4) return;
  const record = value as Record<string, any>;
  if (typeof record.url === 'string' && /\.(?:mp4|m3u8)(?:[?#]|$)/i.test(record.url)) {
    out[record.url] = record;
    return;
  }
  for (const entry of Object.values(record)) collectVideoVariants(entry, out, depth + 1);
}

/**
 * Dados do pin pela fonte pública de informações do pin (JSON leve,
 * sem a página inteira e sem barreira de login): imagem original,
 * páginas do álbum, variantes de vídeo e metadados reais. Devolve
 * undefined quando a resposta não traz o pin; quando traz, o
 * resultado é confirmado — ausência de vídeo/gif é certeza para o
 * erro de tipo incompatível.
 */
export function parsePinterestPinInfo(data: unknown): PinterestPinMedia | undefined {
  const root = data as Record<string, any> | null;
  const pin = Array.isArray(root?.data) ? root.data[0] : undefined;
  if (!pin || typeof pin !== 'object') return undefined;

  const result: PinterestPinMedia = { confirmed: true };

  const pageImages: string[] = [];
  const pages = pin.story_pin_data?.pages;
  if (Array.isArray(pages)) {
    for (const page of pages) {
      const originals = cleanUrl(page?.image?.images?.originals?.url);
      if (isPinimgUrl(originals)) {
        if (!/\.gif(?:[?#]|$)/i.test(originals)) pageImages.push(originals);
        applyImage(result, originals);
      }
      const variants: Record<string, any> = {};
      const blocks = Array.isArray(page?.blocks) ? page.blocks : [];
      for (const block of blocks) {
        collectVideoVariants(block?.video_data?.video_list, variants);
        collectVideoVariants(block?.video_data_v2?.video_list, variants);
        const blockImage = cleanUrl(block?.image?.images?.originals?.url);
        if (isPinimgUrl(blockImage)) {
          if (!/\.gif(?:[?#]|$)/i.test(blockImage)) pageImages.push(blockImage);
          applyImage(result, blockImage);
        }
      }
      if (Object.keys(variants).length > 0) applyVideo(result, pickVideoFromList(variants));
    }
  }
  const uniqueImages = [...new Set(pageImages)];
  if (uniqueImages.length > 1) result.imageUrls = uniqueImages;

  if (!result.imageUrl && !result.gifUrl && pin.images && typeof pin.images === 'object') {
    const sizes = Object.values(pin.images as Record<string, any>)
      .filter(entry => entry && isPinimgUrl(cleanUrl(entry.url)))
      .sort((a, b) => (Number(b.width) || 0) - (Number(a.width) || 0));
    const best = sizes[0] ? upgradeImageUrl(cleanUrl(sizes[0].url) as string) : undefined;
    if (isPinimgUrl(best)) applyImage(result, best);
  }

  const variants: Record<string, any> = {};
  collectVideoVariants(pin.videos?.video_list, variants);
  if (Object.keys(variants).length > 0) applyVideo(result, pickVideoFromList(variants));
  if (result.videoUrl && !isPinimgUrl(result.videoUrl)) {
    result.videoUrl = undefined;
    result.videoIsHls = undefined;
  }

  const title = pin.story_pin_data?.metadata?.pin_title || pin.description || pin.title;
  if (typeof title === 'string' && title.trim()) result.title = title.trim().slice(0, 200);
  const profileUrl = typeof pin.pinner?.profile_url === 'string' ? pin.pinner.profile_url : '';
  const author = profileUrl.match(/pinterest\.[a-z.]+\/([^/]+)\/?/i)?.[1]
    || (typeof pin.pinner?.username === 'string' ? pin.pinner.username : undefined);
  if (author) result.author = author.slice(0, 100);

  if (!result.imageUrl && !result.gifUrl && !result.videoUrl) return undefined;
  return result;
}

/**
 * Dados públicos do pin no formato de incorporação: a página do pin
 * recusa parte das leituras automatizadas (403), mas esta leitura
 * pública devolve o mesmo objeto do pin — imagem original, páginas
 * do pin em páginas e variantes de vídeo. Ausência de mídia aqui é
 * certeza (objeto completo), então `confirmed` fica verdadeiro.
 */
export function parsePinterestWidgetPin(data: unknown): PinterestPinMedia {
  const result: PinterestPinMedia = { confirmed: false };
  const pin = (data as any)?.data?.[0];
  if (!pin || typeof pin !== 'object') return result;
  result.confirmed = true;

  const images = pin.images && typeof pin.images === 'object' ? Object.values(pin.images) : [];
  const biggest = images
    .filter((image: any) => cleanUrl(image?.url))
    .sort((a: any, b: any) => (Number(b.width) || 0) - (Number(a.width) || 0))[0] as any;
  if (biggest) applyImage(result, upgradeImageUrl(cleanUrl(biggest.url) as string));

  if (pin.videos?.video_list && typeof pin.videos.video_list === 'object') {
    applyVideo(result, pickVideoFromList(pin.videos.video_list));
  }

  const pages = pin.story_pin_data?.pages;
  if (Array.isArray(pages)) {
    const pageImages: string[] = [];
    for (const page of pages) {
      const pageImage = cleanUrl(page?.image?.images?.originals?.url)
        ?? (cleanUrl(page?.image?.images?.['736x']?.url)
          ? upgradeImageUrl(cleanUrl(page.image.images['736x'].url) as string)
          : undefined);
      if (pageImage && !/\.gif(?:[?#]|$)/i.test(pageImage)) pageImages.push(pageImage);
      applyImage(result, pageImage);
      const videoList = page?.video?.video_list;
      if (videoList && typeof videoList === 'object') {
        applyVideo(result, pickVideoFromList(videoList));
      }
    }
    const uniqueImages = [...new Set(pageImages)];
    if (uniqueImages.length > 1) result.imageUrls = uniqueImages;
  }

  const title = pin.story_pin_data?.metadata?.pin_title ?? pin.description;
  if (typeof title === 'string' && title.trim()) result.title = title.trim().slice(0, 200);
  const author = pin.pinner?.full_name;
  if (typeof author === 'string' && author.trim()) {
    result.author = author.replace(/&#\d+;/g, '').replace(/\s+/g, ' ').trim().slice(0, 100) || undefined;
  }
  return result;
}
