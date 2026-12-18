import { DownloaderService } from '@services/downloader.service';
import { ValidatorUtil } from '@utils/validator.util';
import { authMiddleware } from '@middlewares/authMiddleware';
import { InvalidParameterError } from '@errors/index';
import { resolvePublicBaseUrl } from '@utils/publicBaseUrl.util';
import { assertReadMethod, readRequestParam } from '@utils/request.util';

const downloaderService = new DownloaderService();

export async function downloadInstagramRoute(req: Request, url: URL): Promise<Response> {
  assertReadMethod(req);
  authMiddleware(req);

  const mediaUrl = await readRequestParam(req, url, ['url', 'link', 'URL']);
  const typeParam = await readRequestParam(req, url, ['type']);

  if (!typeParam || !['image', 'video', 'album'].includes(typeParam)) {
    throw new InvalidParameterError("O parâmetro 'type' é obrigatório para o Instagram e deve ser: 'image', 'video' ou 'album'. Exemplo: ?type=video");
  }

  const dto = ValidatorUtil.validateDownloadPayload({
    url: mediaUrl,
    platform: 'instagram',
    type: typeParam
  });

  const result = await downloaderService.processDownload(dto, {
    baseUrl: resolvePublicBaseUrl(req, url)
  });

  return Response.json(result, { status: 200 });
}
