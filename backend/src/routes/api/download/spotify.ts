import { spotifyService } from '@services/spotify.service';
import { authMiddleware } from '@middlewares/authMiddleware';
import { assertReadMethod, readRequestParam } from '@utils/request.util';
import { resolvePublicBaseUrl } from '@utils/publicBaseUrl.util';

export async function downloadSpotifyRoute(req: Request, url: URL): Promise<Response> {
  assertReadMethod(req);
  authMiddleware(req);

  const rawUrl = await readRequestParam(req, url, ['url', 'link', 'URL']);
  const result = await spotifyService.downloadTrack(rawUrl ?? '');

  const baseUrl = resolvePublicBaseUrl(req, url);

  return Response.json({
    success: true,
    message: 'link do áudio pronto para baixar!',
    mediaType: 'audio',
    downloadUrl: `${baseUrl}/storage/${result.stored.filename}`,
    thumbnail: result.metadata.thumbnail,
    metadata: {
      title: result.metadata.title || 'Spotify Audio',
      duration: result.metadata.duration || 0,
      author: result.metadata.author || 'Spotify',
      thumbnail: result.metadata.thumbnail
    }
  }, { status: 200 });
}
