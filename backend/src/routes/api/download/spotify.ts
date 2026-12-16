import { spotifyService } from '@services/spotify.service';
import { authMiddleware } from '@middlewares/authMiddleware';
import { assertReadMethod, readRequestParam } from '@utils/request.util';
import { InvalidParameterError } from '@errors/index';
import { resolvePublicBaseUrl } from '@utils/publicBaseUrl.util';

export async function downloadSpotifyRoute(req: Request, url: URL): Promise<Response> {
  assertReadMethod(req);
  authMiddleware(req);

  // Dois modos: link da faixa (url/link) ou pesquisa pelo nome da música
  // (name/query/search/q). O link tem prioridade quando os dois vêm.
  const rawUrl = await readRequestParam(req, url, ['url', 'link', 'URL']);
  const name = rawUrl ? undefined : await readRequestParam(req, url, ['name', 'query', 'search', 'q']);
  if (!rawUrl && !name) {
    throw new InvalidParameterError('Informe o link da faixa ou o nome da música para pesquisar.');
  }
  const result = rawUrl
    ? await spotifyService.downloadTrack(rawUrl)
    : await spotifyService.downloadByName(name ?? '');

  const baseUrl = resolvePublicBaseUrl(req, url);

  return Response.json({
    success: true,
    message: 'link do áudio pronto para baixar!',
    mediaType: 'audio',
    downloadUrl: `${baseUrl}/storage/${result.stored.filename}`,
    thumbnail: result.metadata.thumbnail,
    metadata: {
      title: result.metadata.title,
      duration: result.metadata.duration,
      author: result.metadata.author,
      thumbnail: result.metadata.thumbnail
    }
  }, { status: 200 });
}
