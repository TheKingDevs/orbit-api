import { DownloaderService } from '@services/downloader.service';
import { ValidatorUtil } from '@utils/validator.util';
import { authMiddleware } from '@middlewares/authMiddleware';
import { assertReadMethod, readRequestParam } from '@utils/request.util';
import { resolvePublicBaseUrl } from '@utils/publicBaseUrl.util';

const downloaderService = new DownloaderService();

export async function downloadTikTokVideoRoute(req: Request, url: URL): Promise<Response> {
  assertReadMethod(req);
  authMiddleware(req);

  const mediaUrl = await readRequestParam(req, url, ['url', 'link', 'URL']);

  const dto = ValidatorUtil.validateDownloadPayload({
    url: mediaUrl,
    platform: 'tiktok',
    type: 'video'
  });

  const result = await downloaderService.processDownload(dto, {
    baseUrl: resolvePublicBaseUrl(req, url)
  });

  return Response.json(result, { status: 200 });
}
