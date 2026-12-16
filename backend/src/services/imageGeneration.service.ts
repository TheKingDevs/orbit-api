import { randomInt } from 'crypto';
import { mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { DangerError } from '@errors/index';
import { RateLimitError } from '@errors/RateLimitError';
import { imageGenerationMinIntervalMs, imageGenerationTimeoutMs } from '@utils/timeout.util';
import { hashParams, TtlCache } from '@utils/ttlCache.util';
import { storageService } from '@services/storage.service';
import { readBodyWithLimit, readJsonWithLimit } from '@utils/responseLimit.util';
import { childProcessEnv } from '@utils/subprocess.util';

// Geração de imagem pelo serviço de geração de imagens.
//
// Nível gratuito sem chave (GET image.pollinations.ai/prompt/{prompt}): a
// imagem volta no corpo da resposta. O nível gratuito limita a 1 imagem a
// cada 45s por IP de saída (valor informado pelo próprio serviço; a
// documentação pública fala em 15s, mas o servidor devolve 402 com
// "Retry after" de até 45s). Como todos os usuários compartilham o IP de
// saída do servidor, as gerações anônimas são serializadas com esse
// intervalo mínimo.
//
// Chave registrada gratuita (variável IMAGE_GEN_API_KEY, chave secreta do
// serviço, nunca no código): quando definida, a geração usa o endpoint
// autenticado do serviço (gen.pollinations.ai/image/{prompt}) com
// `Authorization: Bearer <chave>`. Segundo a documentação oficial do
// serviço, chaves secretas não têm limite por IP — por isso o intervalo
// mínimo não se aplica nesse modo. A chave é obtida no painel do serviço;
// sem ela, vale o nível gratuito com fila. O endpoint autenticado NÃO foi
// validado ao vivo neste ambiente (não há chave real aqui): o caminho com
// chave é coberto por testes com fetch mockado.
//
// Rotação de IP para contornar o limite do nível gratuito NÃO é
// implementada: os termos do serviço proíbem expressamente contornar
// limites de taxa (§5, "evade rate limits"), com risco de bloqueio do IP
// do servidor e encerramento da conta. A alternativa legítima é a chave
// registrada acima, mais fila e cache.
//
// Cache determinístico: mesmos prompt + modelo + dimensões + seed geram a
// mesma imagem, que nunca é gerada duas vezes (o arquivo armazenado é
// reutilizado). Sem seed explícita, uma seed é sorteada e a geração não
// é cacheável — cada chamada gera uma imagem nova, como esperado.
const ANONYMOUS_IMAGE_API_BASE = 'https://image.pollinations.ai';
const AUTHENTICATED_IMAGE_API_BASE = 'https://gen.pollinations.ai';

const IMAGE_LIMITS = {
  maxResponseBytes: 25 * 1024 * 1024,
  // Faixa da marca do serviço no canto inferior direito, medida nas imagens
  // devolvidas pelo nível gratuito (texto + ícone, ~48 px de altura em
  // 512×512 e 768×768). O corte remove a faixa inteira, sem borrar a imagem.
  watermarkStripPx: 64,
  watermarkStripMaxFraction: 0.2,
  maxQueueWaitMs: 60_000,
  maxRetryWaitMs: 60_000
} as const;

const IMAGE_MODELS = ['flux', 'turbo'] as const;
export type ImageModel = (typeof IMAGE_MODELS)[number];

export const IMAGE_MODEL_NAMES: readonly string[] = IMAGE_MODELS;

const EXTENSION_BY_CONTENT_TYPE: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif'
};

export interface GenerateImageParams {
  prompt: string;
  model: ImageModel;
  width?: number;
  height?: number;
  seed: number;
}

export interface GeneratedImage {
  imageUrl: string;
  width: number;
  height: number;
  seed: number;
}

export interface ImageGenerationRequest {
  prompt: string;
  model: ImageModel;
  width?: number;
  height?: number;
  seed: number;
}

let nextAvailableAt = 0;

/** Invalida o controle de ritmo (ex.: testes). */
export function resetImageGenerationPacing(): void {
  nextAvailableAt = 0;
}

const imageCache = new TtlCache<GeneratedImage>(6 * 60 * 60_000, 200);

/** Limpa o cache determinístico (ex.: testes). */
export function clearImageGenerationCache(): void {
  imageCache.clear();
}

function cacheKey(params: GenerateImageParams): string {
  return hashParams({
    prompt: params.prompt,
    model: params.model,
    width: params.width ?? null,
    height: params.height ?? null,
    seed: params.seed
  });
}

/** Chave registrada do serviço de geração, quando configurada no ambiente. */
export function imageGenerationApiKey(): string | undefined {
  const key = process.env.IMAGE_GEN_API_KEY?.trim();
  return key ? key : undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRetryAfterSeconds(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds > 0) return Math.ceil(seconds);
  return undefined;
}

async function parseUpstreamRetryAfterSeconds(response: Response): Promise<number | undefined> {
  const fromHeader = parseRetryAfterSeconds(response.headers.get('retry-after'));
  if (fromHeader !== undefined) return fromHeader;
  const data = await readJsonWithLimit(response, 256 * 1024).catch(() => null);
  const message =
    data && typeof data === 'object' && !Array.isArray(data) && typeof (data as Record<string, unknown>).error === 'object'
      ? (data as { error: { message?: unknown } }).error.message
      : undefined;
  if (typeof message !== 'string') return undefined;
  const match = /retry after (\d+)s/i.exec(message);
  return match ? Number(match[1]) : undefined;
}

/**
 * Reserva o próximo slot do intervalo mínimo do nível gratuito.
 * A reserva acontece de forma síncrona (sem await entre a leitura e a
 * escrita de `nextAvailableAt`): duas gerações simultâneas nunca ocupam
 * o mesmo slot — a corrida que existia aqui está corrigida.
 * No modo autenticado (chave registrada) não há intervalo mínimo.
 */
async function acquireGenerationSlot(): Promise<void> {
  if (imageGenerationApiKey()) return;
  const now = Date.now();
  const waitMs = nextAvailableAt - now;
  if (waitMs > IMAGE_LIMITS.maxQueueWaitMs) {
    throw new RateLimitError(
      'O limite gratuito de geração de imagem foi atingido. Aguarde antes de tentar novamente.',
      Math.ceil(waitMs / 1000)
    );
  }
  nextAvailableAt = Math.max(nextAvailableAt, now) + imageGenerationMinIntervalMs();
  if (waitMs > 0) await sleep(waitMs);
}

function buildImageUrl(prompt: string, options: { model: ImageModel; width?: number; height?: number; seed: number }): {
  url: string;
  headers: Record<string, string>;
} {
  const params = new URLSearchParams({
    model: options.model,
    seed: String(options.seed),
    // O nível gratuito ignora este parâmetro e mantém a marca; ele é enviado
    // mesmo assim para o caso de o serviço passar a respeitá-lo — a remoção
    // garantida é o corte aplicado abaixo.
    nologo: 'true'
  });
  if (options.width !== undefined) params.set('width', String(options.width));
  if (options.height !== undefined) params.set('height', String(options.height));
  const apiKey = imageGenerationApiKey();
  if (apiKey) {
    return {
      url: `${AUTHENTICATED_IMAGE_API_BASE}/image/${encodeURIComponent(prompt)}?${params.toString()}`,
      headers: { Authorization: `Bearer ${apiKey}` }
    };
  }
  return {
    url: `${ANONYMOUS_IMAGE_API_BASE}/prompt/${encodeURIComponent(prompt)}?${params.toString()}`,
    headers: {}
  };
}

async function fetchGeneratedImage(
  url: string,
  headers: Record<string, string>,
  signal?: AbortSignal
): Promise<{ bytes: Buffer; extension: string }> {
  // 1 retentativa só em 402/429 do nível gratuito, esperando o tempo
  // informado pelo serviço; qualquer outro erro é devolvido como é. No
  // modo autenticado, 402 significa saldo insuficiente — não há o que
  // retentar, então a primeira resposta já vira erro.
  const authenticated = imageGenerationApiKey() !== undefined;
  const maxAttempts = authenticated ? 1 : 2;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    let response: Response;
    try {
      response = await fetch(url, {
        headers,
        signal: signal ?? AbortSignal.timeout(imageGenerationTimeoutMs())
      });
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError' && signal?.aborted) throw error;
      const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
      throw new DangerError(
        timedOut
          ? 'O serviço de geração de imagem excedeu o tempo limite.'
          : 'Não foi possível consultar o serviço de geração de imagem.',
        timedOut ? 504 : 502
      );
    }
    if (response.ok) {
      const contentType = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      const extension = EXTENSION_BY_CONTENT_TYPE[contentType];
      if (!extension) {
        await response.body?.cancel().catch(() => undefined);
        throw new DangerError('O serviço de geração de imagem retornou um formato inesperado.', 502);
      }
      const bytes = Buffer.from(await readBodyWithLimit(response, IMAGE_LIMITS.maxResponseBytes));
      if (bytes.byteLength === 0) throw new DangerError('O serviço de geração de imagem retornou uma imagem vazia.', 502);
      if (bytes.byteLength > IMAGE_LIMITS.maxResponseBytes) {
        throw new DangerError('A imagem gerada excede o limite permitido.', 502);
      }
      return { bytes, extension };
    }
    if ((response.status === 402 || response.status === 429) && !authenticated && attempt === 0) {
      const retryAfterSeconds = await parseUpstreamRetryAfterSeconds(response.clone());
      const waitMs = Math.min((retryAfterSeconds ?? 45) * 1000, IMAGE_LIMITS.maxRetryWaitMs);
      await sleep(waitMs);
      continue;
    }
    const retryAfterSeconds =
      response.status === 402 || response.status === 429 ? await parseUpstreamRetryAfterSeconds(response) : undefined;
    if (retryAfterSeconds !== undefined) {
      throw new RateLimitError('O limite gratuito de geração de imagem foi atingido. Aguarde antes de tentar novamente.', retryAfterSeconds);
    }
    if (response.status === 401) {
      throw new DangerError('A chave registrada de geração de imagem foi rejeitada pelo serviço.', 502);
    }
    const data = await readJsonWithLimit(response, 256 * 1024).catch(() => null);
    const message =
      data && typeof data === 'object' && !Array.isArray(data) && typeof (data as Record<string, unknown>).error === 'object'
        ? (data as { error: { message?: unknown } }).error.message
        : undefined;
    throw new DangerError(
      typeof message === 'string' && message ? message : 'Falha ao gerar a imagem.',
      response.status >= 500 ? 502 : response.status
    );
  }
  throw new DangerError('Não foi possível consultar o serviço de geração de imagem.', 502);
}

async function runFfmpeg(args: string[], timeoutMs = 30_000): Promise<void> {
  const ffmpeg = Bun.which('ffmpeg');
  if (!ffmpeg) throw new DangerError('ffmpeg não encontrado para processar a imagem gerada.', 502);
  const proc = Bun.spawn([ffmpeg, '-y', '-nostdin', '-hide_banner', '-loglevel', 'error', '-protocol_whitelist', 'file', ...args], {
    stdout: 'ignore',
    stderr: 'pipe',
    env: childProcessEnv()
  });
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    proc.kill();
  }, timeoutMs);
  timeout.unref?.();
  await new Response(proc.stderr).text();
  const exitCode = await proc.exited;
  clearTimeout(timeout);
  if (timedOut) throw new DangerError('O processamento da imagem gerada excedeu o tempo limite.', 504);
  if (exitCode !== 0) {
    throw new DangerError('Não foi possível processar a imagem gerada.', 502);
  }
}

async function probeImageDimensions(filePath: string): Promise<{ width: number; height: number }> {
  const ffprobe = Bun.which('ffprobe');
  if (!ffprobe) throw new DangerError('ffprobe não encontrado para medir a imagem gerada.', 502);
  const proc = Bun.spawn(
    [ffprobe, '-v', 'error', '-protocol_whitelist', 'file', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', filePath],
    { stdout: 'pipe', stderr: 'pipe', env: childProcessEnv() }
  );
  const stdout = await new Response(proc.stdout).text();
  const exitCode = await proc.exited;
  if (exitCode !== 0) throw new DangerError('Não foi possível medir a imagem gerada.', 502);
  const [width, height] = stdout.trim().split(',').map(Number);
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) {
    throw new DangerError('Não foi possível medir a imagem gerada.', 502);
  }
  return { width, height };
}

/**
 * Remove a marca do serviço cortando a faixa inferior onde ela fica.
 * Cortar é preferível a borrar (delogo): não deixa artefato visível e o
 * custo é só uma faixa da borda inferior. As dimensões finais devolvidas
 * são as do arquivo após o corte.
 */
async function removeWatermarkStrip(inputPath: string, outputPath: string, height: number, extension: string): Promise<number> {
  const strip = Math.min(
    IMAGE_LIMITS.watermarkStripPx,
    Math.max(0, Math.floor(height * IMAGE_LIMITS.watermarkStripMaxFraction))
  );
  if (strip <= 0) {
    const { copyFile } = await import('fs/promises');
    await copyFile(inputPath, outputPath);
    return height;
  }
  const qualityArgs = extension === 'jpg' ? ['-q:v', '2'] : [];
  await runFfmpeg(['-i', inputPath, '-vf', `crop=iw:ih-${strip}`, ...qualityArgs, outputPath]);
  return height - strip;
}

export function randomSeed(): number {
  return randomInt(0, 1_000_000);
}

/**
 * Gera uma imagem (ou reutiliza o cache determinístico) e devolve o
 * arquivo armazenado. O slot de ritmo é adquirido aqui, pelo chamador
 * que executa a geração — no fluxo de jobs, é o worker da fila (1 worker
 * = serialização garantida); no fluxo síncrono legado, é a própria rota.
 */
export async function generateImage(params: GenerateImageParams, options: { baseUrl: string; signal?: AbortSignal }): Promise<GeneratedImage> {
  const key = cacheKey(params);
  const cached = imageCache.get(key);
  if (cached) return cached;

  await acquireGenerationSlot();

  // Pede a faixa da marca a mais na altura: depois do corte, a
  // imagem sai exatamente na dimensão pedida (antes, 512×512
  // pedido virava 512×448 entregue).
  const requestedHeight = params.height;
  const upstreamHeight = requestedHeight === undefined
    ? undefined
    : requestedHeight + IMAGE_LIMITS.watermarkStripPx;
  const { url, headers } = buildImageUrl(params.prompt, {
    model: params.model,
    width: params.width,
    height: upstreamHeight,
    seed: params.seed
  });
  const { bytes, extension } = await fetchGeneratedImage(url, headers, options.signal);

  const workdir = await mkdtemp(join(tmpdir(), 'orbit-image-'));
  try {
    const rawPath = join(workdir, `raw.${extension}`);
    await writeFile(rawPath, bytes);
    const { width: rawWidth, height: rawHeight } = await probeImageDimensions(rawPath);
    const croppedPath = join(workdir, `cropped.${extension}`);
    const croppedHeight = await removeWatermarkStrip(rawPath, croppedPath, rawHeight, extension);

    // Dimensão pedida é contrato: se a origem devolveu outro tamanho
    // (teto dela, arredondamento), ajusta para o pedido exato.
    let finalPath = croppedPath;
    let finalWidth = rawWidth;
    let finalHeight = croppedHeight;
    const targetWidth = params.width ?? rawWidth;
    const targetHeight = requestedHeight ?? croppedHeight;
    if (targetWidth !== rawWidth || targetHeight !== croppedHeight) {
      finalPath = join(workdir, `final.${extension}`);
      const qualityArgs = extension === 'jpg' ? ['-q:v', '2'] : [];
      await runFfmpeg([
        '-i', croppedPath,
        '-vf', `scale=${targetWidth}:${targetHeight}:flags=lanczos`,
        ...qualityArgs,
        finalPath
      ]);
      finalWidth = targetWidth;
      finalHeight = targetHeight;
    }
    const stored = await storageService.registerLocalFile(finalPath, 'image', extension);
    const result: GeneratedImage = {
      imageUrl: `${options.baseUrl}/storage/${stored.filename}`,
      width: finalWidth,
      height: finalHeight,
      seed: params.seed
    };
    imageCache.set(key, result);
    return result;
  } finally {
    await rm(workdir, { recursive: true, force: true });
  }
}
