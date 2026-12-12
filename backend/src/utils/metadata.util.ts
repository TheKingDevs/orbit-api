import type { MediaMetadata } from '@interface/IDownload';

/**
 * Metadados honestos: só dado real da publicação. Título/autor
 * genéricos ("Pinterest Media", autor "CapCut") e duração 0 são
 * inventados — omitidos em vez de entregues como se fossem reais.
 */
const GENERIC_TITLE = /^(?:pinterest|capcut|facebook|instagram|tiktok|youtube|soundcloud|spotify|threads|media)(?:\s+(?:media|video|vídeo|audio|áudio))?$/i;
const GENERIC_AUTHOR = /^(?:pinterest|capcut|facebook|instagram|tiktok|youtube|soundcloud|spotify|threads|media)$/i;

export function cleanMetadata(metadata: MediaMetadata | undefined): MediaMetadata {
  if (!metadata) return {};
  const title = metadata.title?.trim();
  const author = metadata.author?.trim();
  return {
    ...(title && !GENERIC_TITLE.test(title) ? { title } : {}),
    ...(typeof metadata.duration === 'number' && metadata.duration > 0
      ? { duration: Math.round(metadata.duration) }
      : {}),
    ...(author && !GENERIC_AUTHOR.test(author) ? { author } : {}),
    ...(metadata.thumbnail ? { thumbnail: metadata.thumbnail } : {})
  };
}
