import { DownloaderService } from '@services/downloader.service';
import { ValidatorUtil } from '@utils/validator.util';
import { authMiddleware } from '@middlewares/authMiddleware';
import { assertReadMethod, readRequestParam } from '@utils/request.util';
import { resolvePublicBaseUrl } from '@utils/publicBaseUrl.util';
import { InvalidParameterError } from '@errors/index';

const downloaderService = new DownloaderService();

export async function downloadFacebookRoute(req: Request, url: URL): Promise<Response> {
  assertReadMethod(req);
  authMiddleware(req);

  const mediaUrl = await readRequestParam(req, url, ['url', 'link', 'URL']);
  const typeParam = (await readRequestParam(req, url, ['type'])) || 'video';
  if (!['video', 'image'].includes(typeParam)) {
    throw new InvalidParameterError("O parâmetro 'type' do Facebook deve ser: 'video' ou 'image'. Exemplo: ?type=image");
  }

  const dto = ValidatorUtil.validateDownloadPayload({
    url: mediaUrl,
    platform: 'facebook',
    type: typeParam
  });

  const result = await downloaderService.processDownload(dto, {
    baseUrl: resolvePublicBaseUrl(req, url)
  });

  return Response.json(result, { status: 200 });
}
