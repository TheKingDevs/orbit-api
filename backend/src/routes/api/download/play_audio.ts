import { DownloaderService } from '@services/downloader.service';
import { authMiddleware } from '@middlewares/authMiddleware';
import { resolvePublicBaseUrl } from '@utils/publicBaseUrl.util';
import { InvalidParameterError } from '@errors/index';

const downloaderService = new DownloaderService();

export async function downloadPlayAudioRoute(req: Request, url: URL): Promise<Response> {
  authMiddleware(req);

  const name = url.searchParams.get('name') || url.searchParams.get('query') || url.searchParams.get('q');

  if (!name?.trim()) {
    throw new InvalidParameterError("Informe o nome da música no parâmetro 'name'. Exemplo: ?name=despacito");
  }

  const result = await downloaderService.processDownload(
    { name: name.trim().slice(0, 500), platform: 'youtube', type: 'audio' },
    { baseUrl: resolvePublicBaseUrl(req, url) }
  );

  return Response.json(result, { status: 200 });
}
