import { authMiddleware } from '@middlewares/authMiddleware';
import { DangerError } from '@errors/index';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { getTempDir } from '@utils/temp.util';
import { localProcessTimeoutMs } from '@utils/timeout.util';
import { Semaphore } from '@utils/semaphore.util';
import { extractAnimatedWebpFrames, isAnimatedWebp } from '@utils/animatedWebp.util';
import { childProcessEnv } from '@utils/subprocess.util';

const gifSemaphore = new Semaphore(2);

const MAX_INPUT_BYTES = 20 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 20 * 1024 * 1024;

export async function toGifRoute(req: Request, url: URL): Promise<Response> {
  authMiddleware(req);
  return gifSemaphore.run(() => toGifRouteInternal(req, url));
}

async function toGifRouteInternal(req: Request, url: URL): Promise<Response> {
  const ffmpeg = Bun.which('ffmpeg');
  if (!ffmpeg) throw new DangerError('ffmpeg não encontrado.');
  let input: Uint8Array | undefined;
  const ct = (req.headers.get('content-type') || '').toLowerCase();
  if (req.method === 'POST') {
    if (ct.startsWith('image/') || ct.startsWith('application/octet-stream')) {
      input = new Uint8Array(await req.arrayBuffer());
    } else if (ct.startsWith('multipart/form-data')) {
      const form = await req.formData();
      const file = ['file', 'image'].map(f => form.get(f)).find(v => v instanceof Blob) as Blob | undefined;
      if (file) input = new Uint8Array(await file.arrayBuffer());
    }
  }
  if (!input) throw new DangerError('Envie um arquivo de imagem.', 400);
  if (input.byteLength === 0) throw new DangerError('O arquivo de imagem está vazio.', 400);
  if (input.byteLength > MAX_INPUT_BYTES) throw new DangerError('A imagem excede o limite de 20 MB.', 413);

  const dir = mkdtempSync(join(getTempDir(), 'orbit-to-gif-'));

  try {
    let ffmpegArgs: string[];
    if (isAnimatedWebp(input)) {
      // O ffmpeg não decodifica WebP animado; os quadros são extraídos
      // e compostos antes, e o ffmpeg só monta o GIF com as durações.
      let frames;
      try {
        frames = await extractAnimatedWebpFrames(input, dir);
      } catch (error) {
        throw new DangerError(
          error instanceof Error ? error.message : 'Não foi possível converter a imagem para GIF.',
          400
        );
      }
      const list = frames
        .map(frame => `file '${frame.path}'\nduration ${(frame.durationMs / 1000).toFixed(3)}`)
        .join('\n');
      await Bun.write(`${dir}/frames.txt`, `${list}\n`);
      ffmpegArgs = [
        ffmpeg, '-y', '-nostdin', '-hide_banner', '-loglevel', 'error',
        '-protocol_whitelist', 'file', '-f', 'concat', '-safe', '0', '-i', `${dir}/frames.txt`,
        '-vf', `scale=w='min(iw,1024)':h='min(ih,1024)':force_original_aspect_ratio=decrease,split[s0][s1];[s0]palettegen=stats_mode=diff[p];[s1][p]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle`,
        '-frames:v', '300', '-t', '15', '-loop', '0', `${dir}/out.gif`
      ];
    } else {
      await Bun.write(`${dir}/input.webp`, input);
      ffmpegArgs = [ffmpeg, '-y', '-nostdin', '-hide_banner', '-loglevel', 'error', '-protocol_whitelist', 'file', '-i', `${dir}/input.webp`, '-vf', `scale=w='min(iw,1024)':h='min(ih,1024)':force_original_aspect_ratio=decrease`, '-frames:v', '300', '-t', '15', `${dir}/out.gif`];
    }
    const proc = Bun.spawn(ffmpegArgs, { stdout: 'ignore', stderr: 'pipe', env: childProcessEnv() });
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      proc.kill();
    }, localProcessTimeoutMs());
    timeout.unref?.();
    const [, exitCode] = await Promise.all([
      new Response(proc.stderr).text(),
      proc.exited
    ]);
    clearTimeout(timeout);

    if (timedOut) throw new DangerError('A conversão excedeu o tempo limite.', 504);
    if (exitCode !== 0) throw new DangerError('Não foi possível converter a imagem para GIF.', 400);

    const out = Bun.file(`${dir}/out.gif`);
    if (!(await out.exists())) throw new DangerError('A conversão não gerou um arquivo GIF.', 500);
    if (out.size > MAX_OUTPUT_BYTES) throw new DangerError('O GIF gerado excede o limite de 20 MB.', 413);
    const buf = await out.arrayBuffer();
    return new Response(buf, { headers: { 'Content-Type': 'image/gif', 'Content-Length': String(buf.byteLength) } });
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
}
