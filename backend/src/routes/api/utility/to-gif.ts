import { authMiddleware } from '@middlewares/authMiddleware';
import { markCacheHit } from '@utils/cacheHit.util';
import { DangerError } from '@errors/index';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { getTempDir } from '@utils/temp.util';
import { localProcessTimeoutMs } from '@utils/timeout.util';
import { runHeavyWork } from '@utils/heavyWork.util';
import {
  animatedWebpInfo,
  isAnimatedWebp,
  streamAnimatedWebpFrames
} from '@utils/animatedWebp.util';
import { childProcessEnv } from '@utils/subprocess.util';
import { imageDimensions } from '@utils/imageDims.util';
import { InFlightDedupe, TtlCache, hashBytes } from '@utils/ttlCache.util';
import { childThreadCount, lowPriorityArgv } from '@utils/cpuBudget.util';

const MAX_INPUT_BYTES = 20 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 20 * 1024 * 1024;
const MAX_DURATION_MS = 15_000;

// Converter o mesmo arquivo de novo devolve o GIF guardado: a
// conversão é determinística para os mesmos bytes de entrada.
const gifCache = new TtlCache<Buffer>(10 * 60 * 1000, 50, 12 * 1024 * 1024, buffer => buffer.length);
const gifInFlight = new InFlightDedupe<Buffer>();

export async function toGifRoute(req: Request, url: URL): Promise<Response> {
  void url;
  if (req.method !== 'POST') throw new DangerError('Método não permitido. Use POST.', 405);
  authMiddleware(req);
  // O corpo é lido antes do semáforo: cliente lento enviando o arquivo
  // não pode ocupar um dos poucos slots de conversão.
  const input = await readInput(req);
  if (input.byteLength === 0) throw new DangerError('O arquivo de imagem está vazio.', 400);
  if (input.byteLength > MAX_INPUT_BYTES) throw new DangerError('A imagem excede o limite de 20 MB.', 413);

  const inputDims = imageDimensions(input);
  if (inputDims && (inputDims.width > 4096 || inputDims.height > 4096 || inputDims.width * inputDims.height > 16 * 1024 * 1024)) {
    throw new DangerError('A imagem é grande demais para converter. Reduza as dimensões e tente novamente.', 413);
  }

  const cacheKey = hashBytes(input);
  const cached = gifCache.get(cacheKey);
  if (cached) markCacheHit();
  const output = cached ?? await gifInFlight.run(cacheKey, async () => {
    const converted = await runHeavyWork(2, () => convertToGif(input));
    gifCache.set(cacheKey, converted);
    return converted;
  });

  return new Response(output as unknown as BodyInit, {
    headers: {
      'Content-Type': 'image/gif',
      'Content-Length': String(output.length),
      'Cache-Control': 'private, max-age=3600'
    }
  });
}

async function readInput(req: Request): Promise<Uint8Array> {
  const ct = (req.headers.get('content-type') || '').toLowerCase();
  if (req.method === 'POST') {
    if (ct.startsWith('image/') || ct.startsWith('application/octet-stream')) {
      const declared = Number(req.headers.get('content-length') || 0);
      if (declared > MAX_INPUT_BYTES) throw new DangerError('A imagem excede o limite de 20 MB.', 413);
      return new Uint8Array(await req.arrayBuffer());
    }
    if (ct.startsWith('multipart/form-data')) {
      const form = await req.formData();
      const file = ['file', 'image'].map(f => form.get(f)).find(v => v instanceof Blob) as Blob | undefined;
      if (file) {
        if (file.size > MAX_INPUT_BYTES) throw new DangerError('A imagem excede o limite de 20 MB.', 413);
        return new Uint8Array(await file.arrayBuffer());
      }
    }
  }
  throw new DangerError('Envie um arquivo de imagem.', 400);
}

async function convertToGif(input: Uint8Array): Promise<Buffer> {
  const ffmpeg = Bun.which('ffmpeg');
  if (!ffmpeg) throw new DangerError('Não foi possível converter a imagem para GIF agora. Tente novamente mais tarde.');

  const dir = mkdtempSync(join(getTempDir(), 'orbit-to-gif-'));
  try {
    const outputPath = join(dir, 'out.gif');
    if (isAnimatedWebp(input)) {
      await convertAnimatedWebp(ffmpeg, input, outputPath);
    } else {
      const inputPath = join(dir, 'input.bin');
      await Bun.write(inputPath, input);
      await runFfmpeg(ffmpeg, [
        '-threads', String(childThreadCount()),
        '-protocol_whitelist', 'file', '-i', inputPath,
        '-filter_threads', String(childThreadCount()),
        '-vf', `scale=w='min(iw,1024)':h='min(ih,1024)':force_original_aspect_ratio=decrease`,
        '-frames:v', '300', '-t', '15', outputPath
      ]);
    }

    const out = Bun.file(outputPath);
    if (!(await out.exists())) throw new DangerError('A conversão não gerou um arquivo GIF.', 500);
    if (out.size > MAX_OUTPUT_BYTES) throw new DangerError('O GIF gerado excede o limite de 20 MB.', 413);
    return Buffer.from(await out.arrayBuffer());
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
}

/**
 * WebP animado: o decodificador de vídeo não lê esse formato, então os
 * quadros são compostos aqui e entregues crus (RGBA) ao codificador
 * em fluxo. Durações variáveis viram repetições do quadro numa taxa
 * fixa derivada da menor duração (teto de 50fps), preservando o tempo
 * total de cada quadro sem codificar PNG intermediário em disco.
 */
async function convertAnimatedWebp(ffmpeg: string, input: Uint8Array, outputPath: string): Promise<void> {
  let info;
  try {
    info = animatedWebpInfo(input);
  } catch (error) {
    throw new DangerError(
      error instanceof Error ? error.message : 'Não foi possível converter a imagem para GIF.',
      400
    );
  }

  const minDuration = Math.min(...info.durationsMs);
  let fps = Math.max(1, Math.min(50, Math.round(1000 / minDuration)));
  const repeatsFor = (rate: number) => info.durationsMs.map(
    duration => Math.max(1, Math.round(duration * rate / 1000))
  );
  // Teto de quadros entregues: duração longa com quadro curto não pode
  // virar uma enxurrada de repetições pelo pipe.
  while (fps > 1 && repeatsFor(fps).reduce((sum, n) => sum + n, 0) > 750) {
    fps = Math.max(1, Math.floor(fps / 2));
  }
  const repeats = repeatsFor(fps);

  const proc = Bun.spawn(
    lowPriorityArgv([
      ffmpeg, '-y', '-nostdin', '-hide_banner', '-loglevel', 'error',
      '-threads', String(childThreadCount()),
      '-protocol_whitelist', 'pipe',
      '-f', 'rawvideo', '-pix_fmt', 'rgba',
      '-s', `${info.width}x${info.height}`,
      '-framerate', String(fps),
      '-i', 'pipe:0',
      '-filter_threads', String(childThreadCount()),
      '-vf', `scale=w='min(iw,1024)':h='min(ih,1024)':force_original_aspect_ratio=decrease,split[s0][s1];[s0]palettegen=stats_mode=diff[p];[s1][p]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle`,
      '-frames:v', '750', '-t', '15', '-loop', '0', outputPath
    ]),
    { stdin: 'pipe', stdout: 'ignore', stderr: 'pipe', env: childProcessEnv() }
  );

  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    proc.kill();
  }, localProcessTimeoutMs());
  timeout.unref?.();

  const stderrPromise = new Response(proc.stderr).text();
  let elapsedMs = 0;
  try {
    await streamAnimatedWebpFrames(input, async (rgba, durationMs, index) => {
      if (elapsedMs >= MAX_DURATION_MS) return;
      elapsedMs += durationMs;
      for (let repeat = 0; repeat < repeats[index]; repeat += 1) {
        proc.stdin.write(rgba);
        await proc.stdin.flush();
      }
    });
  } catch (error) {
    proc.kill();
    await proc.exited.catch(() => undefined);
    clearTimeout(timeout);
    if (timedOut) throw new DangerError('A conversão excedeu o tempo limite.', 504);
    throw new DangerError(
      error instanceof Error ? error.message : 'Não foi possível converter a imagem para GIF.',
      400
    );
  }
  await Promise.resolve(proc.stdin.end()).catch(() => undefined);
  await stderrPromise;
  const exitCode = await proc.exited;
  clearTimeout(timeout);

  if (timedOut) throw new DangerError('A conversão excedeu o tempo limite.', 504);
  if (exitCode !== 0) throw new DangerError('Não foi possível converter a imagem para GIF.', 400);
}

async function runFfmpeg(ffmpeg: string, args: string[]): Promise<void> {
  const proc = Bun.spawn(
    lowPriorityArgv([ffmpeg, '-y', '-nostdin', '-hide_banner', '-loglevel', 'error', ...args]),
    { stdout: 'ignore', stderr: 'pipe', env: childProcessEnv() }
  );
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
}
