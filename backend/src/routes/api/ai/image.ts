import { randomInt } from 'crypto';
import { mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { authMiddleware } from '@middlewares/authMiddleware';
import { DangerError, InvalidParameterError } from '@errors/index';
import { RateLimitError } from '@errors/RateLimitError';
import { jsonResponse } from '@utils/request.util';
import { imageGenerationMinIntervalMs, imageGenerationTimeoutMs } from '@utils/timeout.util';
import { resolvePublicBaseUrl } from '@utils/publicBaseUrl.util';
import { storageService } from '@services/storage.service';

// Geração de imagem síncrona pelo nível gratuito sem chave do serviço de
// geração (GET image.pollinations.ai/prompt/{prompt}): a imagem volta no
// corpo da resposta, sem job nem polling. O nível gratuito serve seu modelo
// padrão (o parâmetro `model` é aceito e encaminhado, mas o serviço pode
// atender com o modelo padrão do nível) e limita a 1 imagem a cada 45s por
// IP de saída (valor informado pelo próprio serviço; a documentação pública
// fala em 15s, mas o servidor devolve 402 com "Retry after" de até 45s).
// Como todos os usuários compartilham o IP de saída do servidor, as
// gerações são serializadas com esse intervalo mínimo; quando a fila
// estouraria o tempo limite da rota, a resposta é 429 com Retry-After —
// nunca um progresso inventado.
const IMAGE_API_BASE = 'https://image.pollinations.ai';

const IMAGE_LIMITS = {
  promptMaxLength: 2000,
  dimensionMin: 64,
  dimensionMax: 2048,
  seedMin: 0,
  seedMax: 2147483647,
  // Teto de bytes do corpo upstream: pouco acima do teto de 20 MB do
  // armazenamento de imagens; o storage impõe o limite final.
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
type ImageModel = (typeof IMAGE_MODELS)[number];

const EXTENSION_BY_CONTENT_TYPE: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif'
};

// Campos do contrato antigo (job assíncrono) que não existem mais: rejeitar
// com mensagem clara em vez de ignorar em silêncio.
const REMOVED_FIELDS = ['negative_prompt', 'steps', 'r2', 'webhook'] as const;

let nextAvailableAt = 0;

/** Invalida o controle de ritmo (ex.: testes). */
export function resetImageGenerationPacing(): void {
  nextAvailableAt = 0;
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
  const data = await response.json().catch(() => null);
  const message =
    data && typeof data === 'object' && !Array.isArray(data) && typeof (data as Record<string, unknown>).error === 'object'
      ? (data as { error: { message?: unknown } }).error.message
      : undefined;
  if (typeof message !== 'string') return undefined;
  const match = /retry after (\d+)s/i.exec(message);
  return match ? Number(match[1]) : undefined;
}

/**
 * Serializa as gerações respeitando o intervalo mínimo do nível gratuito.
 * Se a espera passaria do teto, devolve 429 com Retry-After em vez de
 * segurar a requisição além do tempo limite da rota.
 */
async function acquireGenerationSlot(): Promise<void> {
  const waitMs = nextAvailableAt - Date.now();
  if (waitMs > IMAGE_LIMITS.maxQueueWaitMs) {
    throw new RateLimitError(
      'O limite gratuito de geração de imagem foi atingido. Aguarde antes de tentar novamente.',
      Math.ceil(waitMs / 1000)
    );
  }
  if (waitMs > 0) await sleep(waitMs);
  nextAvailableAt = Date.now() + imageGenerationMinIntervalMs();
}

function buildImageUrl(prompt: string, options: { model: ImageModel; width?: number; height?: number; seed: number }): string {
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
  return `${IMAGE_API_BASE}/prompt/${encodeURIComponent(prompt)}?${params.toString()}`;
}

async function fetchGeneratedImage(url: string): Promise<{ bytes: Buffer; extension: string }> {
  // 1 retentativa só em 402/429 (limite gratuito por IP de saída), esperando
  // o tempo informado pelo serviço; qualquer outro erro é devolvido como é.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let response: Response;
    try {
      response = await fetch(url, { signal: AbortSignal.timeout(imageGenerationTimeoutMs()) });
    } catch (error) {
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
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.byteLength === 0) throw new DangerError('O serviço de geração de imagem retornou uma imagem vazia.', 502);
      if (bytes.byteLength > IMAGE_LIMITS.maxResponseBytes) {
        throw new DangerError('A imagem gerada excede o limite permitido.', 502);
      }
      return { bytes, extension };
    }
    if ((response.status === 402 || response.status === 429) && attempt === 0) {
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
    const data = await response.json().catch(() => null);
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
  const proc = Bun.spawn([ffmpeg, '-y', '-nostdin', '-hide_banner', '-loglevel', 'error', ...args], {
    stdout: 'ignore',
    stderr: 'pipe'
  });
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    proc.kill();
  }, timeoutMs);
  timeout.unref?.();
  const stderr = await new Response(proc.stderr).text();
  const exitCode = await proc.exited;
  clearTimeout(timeout);
  if (timedOut) throw new DangerError('O processamento da imagem gerada excedeu o tempo limite.', 504);
  if (exitCode !== 0) {
    throw new DangerError(`Não foi possível processar a imagem gerada: ${stderr.split('\n').pop() || 'erro desconhecido'}`, 502);
  }
}

async function probeImageDimensions(filePath: string): Promise<{ width: number; height: number }> {
  const ffprobe = Bun.which('ffprobe');
  if (!ffprobe) throw new DangerError('ffprobe não encontrado para medir a imagem gerada.', 502);
  const proc = Bun.spawn(
    [ffprobe, '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', filePath],
    { stdout: 'pipe', stderr: 'pipe' }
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

function parseDimension(value: unknown, field: 'width' | 'height'): number | undefined {
  if (value === undefined) return undefined;
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < IMAGE_LIMITS.dimensionMin || parsed > IMAGE_LIMITS.dimensionMax) {
    throw new InvalidParameterError(
      `O campo "${field}" deve ser um número inteiro entre ${IMAGE_LIMITS.dimensionMin} e ${IMAGE_LIMITS.dimensionMax}.`
    );
  }
  return parsed;
}

function parseSeed(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < IMAGE_LIMITS.seedMin || parsed > IMAGE_LIMITS.seedMax) {
    throw new InvalidParameterError(
      `O campo "seed" deve ser um número inteiro entre ${IMAGE_LIMITS.seedMin} e ${IMAGE_LIMITS.seedMax}.`
    );
  }
  return parsed;
}

function parseModel(value: unknown): ImageModel {
  if (value === undefined) return 'flux';
  if (typeof value !== 'string' || !(IMAGE_MODELS as readonly string[]).includes(value)) {
    throw new InvalidParameterError(`O campo "model" deve ser um dos valores: ${IMAGE_MODELS.join(', ')}.`);
  }
  return value as ImageModel;
}

export async function imageGenerationRoute(req: Request): Promise<Response> {
  if (req.method !== 'POST') throw new DangerError('Método não permitido. Use POST.', 405);
  authMiddleware(req);

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    throw new InvalidParameterError('Envie um corpo JSON válido.');
  }

  for (const field of REMOVED_FIELDS) {
    if (body[field] !== undefined) {
      throw new InvalidParameterError(
        `O campo "${field}" não é mais suportado: a geração de imagem agora é síncrona e não aceita esse ajuste.`
      );
    }
  }

  if (typeof body.prompt !== 'string' || !body.prompt.trim()) {
    throw new InvalidParameterError('O campo "prompt" é obrigatório.');
  }
  if (body.prompt.trim().length > IMAGE_LIMITS.promptMaxLength) {
    throw new InvalidParameterError(`O campo "prompt" deve ter no máximo ${IMAGE_LIMITS.promptMaxLength} caracteres.`);
  }

  const params: Record<string, unknown> = {};
  if (body.params !== undefined) {
    if (!body.params || typeof body.params !== 'object' || Array.isArray(body.params)) {
      throw new InvalidParameterError('O campo "params" deve ser um objeto JSON.');
    }
    Object.assign(params, body.params);
    for (const field of REMOVED_FIELDS) {
      if (params[field] !== undefined) {
        throw new InvalidParameterError(
          `O campo "params.${field}" não é mais suportado: a geração de imagem agora é síncrona e não aceita esse ajuste.`
        );
      }
    }
  }

  const width = parseDimension(body.width ?? params.width, 'width');
  const height = parseDimension(body.height ?? params.height, 'height');
  const seed = parseSeed(body.seed ?? params.seed) ?? randomInt(0, 1_000_000);
  const model = parseModel(body.model ?? params.model);

  await acquireGenerationSlot();

  const url = buildImageUrl(body.prompt.trim(), { model, width, height, seed });
  const { bytes, extension } = await fetchGeneratedImage(url);

  const workdir = await mkdtemp(join(tmpdir(), 'orbit-image-'));
  try {
    const rawPath = join(workdir, `raw.${extension}`);
    await writeFile(rawPath, bytes);
    const { width: rawWidth, height: rawHeight } = await probeImageDimensions(rawPath);
    const finalPath = join(workdir, `final.${extension}`);
    const finalHeight = await removeWatermarkStrip(rawPath, finalPath, rawHeight, extension);
    const stored = await storageService.registerLocalFile(finalPath, 'image', extension);
    const baseUrl = resolvePublicBaseUrl(req, new URL(req.url));
    return jsonResponse({
      success: true,
      imageUrl: `${baseUrl}/storage/${stored.filename}`,
      width: rawWidth,
      height: finalHeight,
      seed
    });
  } finally {
    await rm(workdir, { recursive: true, force: true });
  }
}

export async function imageGenerationStatusRoute(req: Request, _url: URL): Promise<Response> {
  if (req.method !== 'GET') throw new DangerError('Método não permitido. Use GET.', 405);
  authMiddleware(req, undefined, false);
  throw new DangerError(
    'A geração de imagem agora é síncrona: POST /api/ai/image devolve a imagem diretamente. A consulta por id foi removida.',
    410
  );
}
