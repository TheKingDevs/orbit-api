import { authMiddleware } from '@middlewares/authMiddleware';
import { InvalidParameterError } from '@errors/index';
import { assertReadMethod, jsonResponse, readRequestParam } from '@utils/request.util';
import { btchDownloaderService } from '@services/btchDownloader.service';
import { resolvePublicBaseUrl } from '@utils/publicBaseUrl.util';
import type { BtchMediaKind } from '@interface/IBtchDownloader';
import type { BtchDownloadPlatform } from '@apptypes/download.type';

function mediaKind(type: string | undefined, label: string): BtchMediaKind {
  type = type || 'auto';
  if (!['auto', 'video', 'image'].includes(type)) {
    throw new InvalidParameterError(
      `O parâmetro 'type' do ${label} deve ser: 'auto', 'video' ou 'image'. Exemplo: ?type=image`
    );
  }
  return type as BtchMediaKind;
}

function downloadRoute(platform: BtchDownloadPlatform, label: string, withType: boolean) {
  return async (req: Request, url: URL): Promise<Response> => {
    assertReadMethod(req);
    authMiddleware(req);
    const value = await readRequestParam(req, url, ['url', 'link', 'URL']);
    const type = withType ? mediaKind(await readRequestParam(req, url, ['type']), label) : 'auto';
    return jsonResponse(await btchDownloaderService.download(platform, value, type, resolvePublicBaseUrl(req, url)));
  };
}

export const downloadThreadsRoute = downloadRoute('threads', 'Threads', true);

export const downloadGoogleDriveRoute = downloadRoute('google-drive', 'Google Drive', false);

export const downloadTwitterRoute = downloadRoute('twitter', 'Twitter/X', true);
