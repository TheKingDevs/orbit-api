import { capCutService } from '@services/capcut.service';
import { ytDlpService } from '@services/ytdlp.service';
import { storageService } from '@services/storage.service';
import { authMiddleware } from '@middlewares/authMiddleware';
import { assertReadMethod, readRequestParam } from '@utils/request.util';
import { validateSafeUrl } from '@utils/urlSecurity.util';
import { resolvePublicBaseUrl } from '@utils/publicBaseUrl.util';
import { Logger } from '@utils/logger';
import { cleanMetadata } from '@utils/metadata.util';
import { childProcessEnv } from '@utils/subprocess.util';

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

  // Arquivo de template é pequeno: baixar de verdade permite medir
  // a duração real (declarada na página: 17s; arquivo: 22,9s) e
  // entregar com tamanho exato. Se o download falhar, referência.
  const stored = await storageService.saveFromUrl(resolved.directUrl, 'video', 'mp4', {}, 30_000)
    .catch(() => storageService.registerRemote(resolved.directUrl, 'video', 'mp4'));
  const probedDuration = await probeLocalDuration(stored.path);
  const metadata = cleanMetadata({
    ...resolved.metadata,
    duration: probedDuration ?? resolved.metadata.duration
  });

  return {
    success: true,
    message: 'link do vídeo pronto para baixar!',
    mediaType: 'video',
    downloadUrl: storageService.signedUrl(baseUrl, stored.filename),
    ...(resolved.cached ? { cached: true } : {}),
    thumbnail: metadata.thumbnail,
    metadata
  };
}

/** Duração real do arquivo remoto, com prazo curto e só HTTPS. */
async function probeLocalDuration(filePath: string): Promise<number | undefined> {
  const ffprobe = Bun.which('ffprobe');
  if (!ffprobe) return undefined;
  try {
    const proc = Bun.spawn(
      [ffprobe, '-v', 'error', '-protocol_whitelist', 'file',
        '-show_entries', 'format=duration', '-of', 'csv=p=0', filePath],
      { stdout: 'pipe', stderr: 'ignore', env: childProcessEnv() }
    );
    const timeout = setTimeout(() => proc.kill(), 6_000);
    timeout.unref?.();
    const output = await new Response(proc.stdout).text();
    await proc.exited;
    clearTimeout(timeout);
    const seconds = Number.parseFloat(output.trim());
    return Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds) : undefined;
  } catch {
    return undefined;
  }
}
