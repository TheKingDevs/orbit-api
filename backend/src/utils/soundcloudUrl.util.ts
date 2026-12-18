import { WarningError } from '@errors/index';

/**
 * Link de faixa do SoundCloud no formato canônico que o extrator
 * lê sem rodeio: host principal, caminho usuario/faixa e só o
 * parâmetro secreto quando ele existe. Parâmetros de compartilhamento
 * (si, utm_*, in) não mudam a faixa e só atrapalham a leitura.
 *
 * Link curto (on.soundcloud.com) não traz o caminho: quem chama
 * resolve o redirecionamento e normaliza o destino. Link de álbum
 * (usuario/sets/nome) e de perfil não são faixa: erro simples
 * dizendo o que enviar, em vez de falha genérica depois de uma
 * extração longa.
 */
export function isSoundCloudShortUrl(rawUrl: string): boolean {
  try {
    return new URL(rawUrl).hostname.toLowerCase() === 'on.soundcloud.com';
  } catch {
    return false;
  }
}

const RESERVED_FIRST_SEGMENTS = new Set([
  'discover', 'search', 'you', 'upload', 'settings', 'messages',
  'notifications', 'stream', 'charts', 'tags', 'people', 'pages'
]);

export function normalizeSoundCloudTrackUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new WarningError('Envie o link de uma faixa pública do SoundCloud.', 400);
  }
  const host = parsed.hostname.toLowerCase();
  if (!(host === 'soundcloud.com' || host.endsWith('.soundcloud.com'))) {
    throw new WarningError('Envie o link de uma faixa pública do SoundCloud.', 400);
  }
  const segments = parsed.pathname.split('/').filter(Boolean)
    .map(segment => {
      try { return decodeURIComponent(segment); } catch { return segment; }
    });
  if (segments.length >= 2 && segments[1] === 'sets') {
    throw new WarningError(
      'Este link é de um álbum. Envie o link da faixa que você quer baixar.',
      422
    );
  }
  const [user, track, secret] = segments;
  if (
    !user || !track
    || RESERVED_FIRST_SEGMENTS.has(user.toLowerCase())
    || ['sets', 'likes', 'tracks', 'albums', 'reposts', 'followers', 'following'].includes(track.toLowerCase())
    || segments.length > 3
    || !/^[A-Za-z0-9._~-]+$/.test(user)
    || !/^[A-Za-z0-9._~-]+$/.test(track)
    || (secret !== undefined && !/^s-[A-Za-z0-9_-]+$/.test(secret))
  ) {
    throw new WarningError('Envie o link de uma faixa pública do SoundCloud.', 422);
  }
  const canonical = new URL(`https://soundcloud.com/${user}/${track}${secret ? `/${secret}` : ''}`);
  const secretToken = parsed.searchParams.get('s');
  if (secretToken && /^[A-Za-z0-9_-]+$/.test(secretToken)) {
    canonical.searchParams.set('s', secretToken);
  }
  return canonical.toString();
}
