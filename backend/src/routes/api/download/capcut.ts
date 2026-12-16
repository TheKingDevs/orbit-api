import { capCutService } from '@services/capcut.service';
import { ytDlpService } from '@services/ytdlp.service';
import { storageService } from '@services/storage.service';
import { authMiddleware } from '@middlewares/authMiddleware';
import { assertReadMethod, readRequestParam } from '@utils/request.util';
import { validateSafeUrl } from '@utils/urlSecurity.util';
import { resolvePublicBaseUrl } from '@utils/publicBaseUrl.util';
import { Logger } from '@utils/logger';

export async function downloadCapCutRoute(req: Request, url: URL): Promise<Response> {
  assertReadMethod(req);
  authMiddleware(req);

  const rawUrl = await readRequestParam(req, url, ['url', 'link', 'URL']);
  return Response.json(await downloadCapCut(rawUrl, resolvePublicBaseUrl(req, url)), { status: 200 });
}

/** Mesmo download do recurso síncrono, para o trabalho assíncrono. */
export async function downloadCapCut(rawUrl: string, baseUrl: string): Promise<Record<string, unknown>> {
  const validatedUrl = validateSafeUrl(rawUrl, { platform: 'capcut', fieldName: 'url' });

  let resolved;
  try {
    resolved = await capCutService.resolveTemplate(validatedUrl);
  } catch (scraperError) {
    Logger.warning('Scraper do CapCut falhou; tentando extrator genérico.', 'CapCut');
    resolved = await ytDlpService.resolve(validatedUrl, 'video').catch(() => {
      throw scraperError;
    });
  }

  const stored = await storageService.registerRemote(resolved.directUrl, 'video', 'mp4');

  return {
    success: true,
    message: 'link do vídeo pronto para baixar!',
    mediaType: 'video',
    downloadUrl: `${baseUrl}/storage/${stored.filename}`,
    thumbnail: resolved.metadata.thumbnail,
    metadata: {
      title: resolved.metadata.title,
      duration: resolved.metadata.duration,
      author: resolved.metadata.author,
      thumbnail: resolved.metadata.thumbnail
    }
  };
}
