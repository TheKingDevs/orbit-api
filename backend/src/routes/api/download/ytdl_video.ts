import { DownloaderService } from '@services/downloader.service';
import { ValidatorUtil } from '@utils/validator.util';
import { authMiddleware } from '@middlewares/authMiddleware';
import { assertReadMethod, readRequestParam } from '@utils/request.util';
import { resolvePublicBaseUrl } from '@utils/publicBaseUrl.util';

const downloaderService = new DownloaderService();

export async function downloadYtdlVideoRoute(req: Request, url: URL): Promise<Response> {
  assertReadMethod(req);
  authMiddleware(req);

  const mediaUrl = await readRequestParam(req, url, ['url', 'link', 'URL']);
  const quality = await readRequestParam(req, url, ['quality']);

  const dto = ValidatorUtil.validateDownloadPayload({
    url: mediaUrl,
    platform: 'youtube',
    type: 'video',
    quality
  });

  const result = await downloaderService.processDownload(dto, {
    baseUrl: resolvePublicBaseUrl(req, url)
  });

  return Response.json(result, { status: 200 });
}
