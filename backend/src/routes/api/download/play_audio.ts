import { DownloaderService } from '@services/downloader.service';
import { ValidatorUtil } from '@utils/validator.util';
import { authMiddleware } from '@middlewares/authMiddleware';
import { resolvePublicBaseUrl } from '@utils/publicBaseUrl.util';
import { InvalidParameterError } from '@errors/index';
import { assertReadMethod, assertSearchNameLength, readRequestParam } from '@utils/request.util';

const downloaderService = new DownloaderService();

export async function downloadPlayAudioRoute(req: Request, url: URL): Promise<Response> {
  assertReadMethod(req);
  authMiddleware(req);

  const name = await readRequestParam(req, url, ['name', 'query', 'q']);

  if (!name?.trim()) {
    throw new InvalidParameterError("Informe o nome da música no parâmetro 'name'. Exemplo: ?name=despacito");
  }

  const result = await downloaderService.processDownload(
    ValidatorUtil.validateDownloadPayload({ name: assertSearchNameLength(name), platform: 'youtube', type: 'audio', quality: await readRequestParam(req, url, ['quality']) }),
    { baseUrl: resolvePublicBaseUrl(req, url) }
  );

  return Response.json(result, { status: 200 });
}
