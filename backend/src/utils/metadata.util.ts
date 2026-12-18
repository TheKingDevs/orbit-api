import type { MediaMetadata } from '@interface/IDownload';

/**
 * Metadados honestos: só dado real da publicação. Título/autor
 * genéricos ("Pinterest Media", autor "CapCut") e duração 0 são
 * inventados — omitidos em vez de entregues como se fossem reais.
 */
const GENERIC_TITLE = /^(?:pinterest|capcut|facebook|instagram|tiktok|youtube|soundcloud|spotify|threads|media)(?:\s+(?:media|video|vídeo|audio|áudio))?$/i;
const GENERIC_AUTHOR = /^(?:pinterest|capcut|facebook|instagram|tiktok|youtube|soundcloud|spotify|threads|media)$/i;

export interface CleanMetadata {
  title: string | null;
  duration: number | null;
  author: string | null;
  thumbnail: string | null;
}

/**
 * Contrato estável: os quatro campos sempre presentes, com null
 * quando o dado real não existe — campo omitido quebrava cliente
 * que lê metadata.title direto.
 */
export function cleanMetadata(metadata: MediaMetadata | undefined): CleanMetadata {
  const title = metadata?.title?.trim();
  const author = metadata?.author?.trim();
  return {
    title: title && !GENERIC_TITLE.test(title) ? title : null,
    duration: typeof metadata?.duration === 'number' && metadata.duration > 0
      ? Math.round(metadata.duration)
      : null,
    author: author && !GENERIC_AUTHOR.test(author) ? author : null,
    thumbnail: metadata?.thumbnail ? metadata.thumbnail : null
  };
}
