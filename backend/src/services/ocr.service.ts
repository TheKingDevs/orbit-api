import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { DangerError, InvalidParameterError } from '@errors/index';
import type { IOcrService, OcrResult } from '@interface/IOcr';
import type { OcrLanguage } from '@apptypes/ai.type';
import { getTempDir } from '@utils/temp.util';
import { localProcessTimeoutMs, ocrTimeoutMs } from '@utils/timeout.util';
import { runHeavyWork } from '@utils/heavyWork.util';
import { childProcessEnv } from '@utils/subprocess.util';
import { InFlightDedupe, TtlCache, hashBytes, estimatedByteSize } from '@utils/ttlCache.util';
import { imageDimensions } from '@utils/imageDims.util';
import type { OcrResult as OcrResultType } from '@interface/IOcr';
import { childThreadCount, lowPriorityArgv } from '@utils/cpuBudget.util';

// Mesma imagem + idioma: o texto não muda. Cache curto e dedupe de
// pedidos simultâneos evitam repetir o processo de leitura.
const ocrCache = new TtlCache<OcrResultType>(10 * 60 * 1000, 100, 2 * 1024 * 1024, estimatedByteSize);
const ocrInFlight = new InFlightDedupe<OcrResultType>();
// Acima deste lado, reduzir antes de ler: imagem de 8000px leva
// dezenas de segundos e o texto continua legível em 3000px.
const MAX_OCR_SIDE = 3000;

/** Lê a saída do processo com teto: imagem patológica não gera texto sem fim. */
async function readStreamCapped(stream: ReadableStream<Uint8Array>, maxBytes: number): Promise<string> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        break;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return new TextDecoder().decode(Buffer.concat(chunks.map(chunk => Buffer.from(chunk))));
}

const MAX_IMAGE_BYTES = 15 * 1024 * 1024;

const IMAGE_FORMATS: Array<{ extension: string; matches: (data: Buffer) => boolean }> = [
  { extension: 'png', matches: data => data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  { extension: 'jpg', matches: data => data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff },
  { extension: 'gif', matches: data => data.length >= 6 && ['GIF87a', 'GIF89a'].includes(data.toString('ascii', 0, 6)) },
  { extension: 'webp', matches: data => data.length >= 12 && data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP' },
  { extension: 'bmp', matches: data => data.length >= 2 && data.toString('ascii', 0, 2) === 'BM' },
  { extension: 'tif', matches: data => data.length >= 4 && (data.subarray(0, 4).equals(Buffer.from([0x49, 0x49, 0x2a, 0x00])) || data.subarray(0, 4).equals(Buffer.from([0x4d, 0x4d, 0x00, 0x2a]))) }
];

function detectImageFormat(data: Buffer): string | undefined {
  return IMAGE_FORMATS.find(format => format.matches(data))?.extension;
}


interface LanguageAttempt {
  engine: string;
  declared: string;
}

const LANGUAGE_ATTEMPTS: Record<OcrLanguage, LanguageAttempt[]> = {
  pt: [{ engine: 'por', declared: 'pt' }],
  en: [{ engine: 'eng', declared: 'en' }],
  es: [
    { engine: 'spa', declared: 'es' },
    { engine: 'por', declared: 'pt' }
  ],
  auto: [
    { engine: 'por+eng+spa', declared: 'pt+en+es' },
    { engine: 'por+eng', declared: 'pt+en' },
    { engine: 'por', declared: 'pt' }
  ]
};

class OcrLanguageUnavailable extends Error {}

class OcrServiceImpl implements IOcrService {
  async recognize(data: Uint8Array, language: OcrLanguage): Promise<OcrResult> {
    const cacheKey = data.byteLength ? `${language}:${hashBytes(data)}` : '';
    const cached = cacheKey ? ocrCache.get(cacheKey) : undefined;
    if (cached) return cached;
    const run = () => runHeavyWork(2, () => this.recognizeInternal(data, language));
    if (!cacheKey) return run();
    return ocrInFlight.run(cacheKey, async () => {
      const result = await run();
      ocrCache.set(cacheKey, result);
      return result;
    });
  }

  private async recognizeInternal(data: Uint8Array, language: OcrLanguage): Promise<OcrResult> {
    if (data.byteLength === 0) {
      throw new InvalidParameterError('A imagem enviada está vazia.');
    }

    if (data.byteLength > MAX_IMAGE_BYTES) {
      throw new DangerError('Imagem muito grande. O limite é de 15 MB.', 413);
    }

    const image = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    // Mesmo teto de pixels dos outros caminhos de imagem: a redução
    // prévia decodifica o quadro inteiro antes de escalar.
    const headerDims = imageDimensions(image);
    if (headerDims && (headerDims.width > 8192 || headerDims.height > 8192 || headerDims.width * headerDims.height > 16 * 1024 * 1024)) {
      throw new InvalidParameterError('A imagem é grande demais para ler. Reduza as dimensões e tente novamente.');
    }
    const extension = detectImageFormat(image);

    if (!extension) {
      throw new InvalidParameterError(
        'Formato de imagem não suportado. Envie PNG, JPEG, GIF, WebP, BMP ou TIFF.',
        [{ field: 'file', message: 'O arquivo enviado não é uma imagem válida.' }]
      );
    }

    const binary = process.env.TESSERACT_PATH?.trim() || 'tesseract';
    const executable = Bun.which(binary) ?? (existsSync(binary) ? binary : undefined);

    if (!executable) {
      throw new DangerError('Não foi possível ler o texto desta imagem agora. Tente novamente mais tarde.', 503);
    }

    const directory = mkdtempSync(join(getTempDir(), 'orbit-ocr-'));
    const inputPath = join(directory, `input.${extension}`);

    try {
      writeFileSync(inputPath, image);
      const ocrInputPath = await this.prepareInput(inputPath, directory, image);

      let lastUnavailable: unknown;
      for (const attempt of LANGUAGE_ATTEMPTS[language]) {
        try {
          const text = await this.runEngine(executable, ocrInputPath, attempt.engine);
          return { text: text.trim(), language: attempt.declared };
        } catch (error) {
          if (!(error instanceof OcrLanguageUnavailable)) throw error;
          lastUnavailable = error;
        }
      }
      void lastUnavailable;
      throw new DangerError(
        'Não foi possível ler o texto neste idioma agora. Tente novamente mais tarde.',
        503
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }

  private async runEngine(
    executable: string,
    inputPath: string,
    engineLanguage: string
  ): Promise<string> {
    let processHandle: Bun.ReadableSubprocess;
    try {
      processHandle = Bun.spawn(
        lowPriorityArgv([
          executable, inputPath, 'stdout',
          '-l', engineLanguage,
          '--oem', '1',
          '--psm', '3',
          // A imagem preparada já vem ampliada; declarar a resolução
          // evita que o leitor subestime o tamanho da letra e perca
          // acentos pequenos (tilde, cedilha, ponto do i).
          '--dpi', '300'
        ]),
        // Poucas threads internas: em fração de CPU, o paralelismo
        // padrão só disputa a mesma cota.
        { stdout: 'pipe', stderr: 'pipe', env: childProcessEnv({ OMP_THREAD_LIMIT: String(childThreadCount()) }) }
      );
    } catch {
      throw new DangerError('Não foi possível ler o texto desta imagem agora. Tente novamente mais tarde.', 503);
    }

    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      processHandle.kill();
    }, ocrTimeoutMs());
    timeout.unref?.();

    const [text, stderr, exitCode] = await Promise.all([
      readStreamCapped(processHandle.stdout, 1024 * 1024),
      readStreamCapped(processHandle.stderr, 64 * 1024),
      processHandle.exited
    ]);
    clearTimeout(timeout);

    if (timedOut) {
      throw new DangerError('A leitura do texto demorou demais. Tente com uma imagem menor.', 504);
    }

    if (exitCode !== 0) {
      if (/failed loading language|error opening data file|tessdata/i.test(stderr)) {
        throw new OcrLanguageUnavailable(engineLanguage);
      }
      throw new InvalidParameterError('Não foi possível ler o conteúdo desta imagem.');
    }

    return text;
  }

  /**
   * Prepara a imagem para leitura: letra pequena é ampliada, imagem
   * gigante é reduzida ao teto, e tudo passa por cinza, contraste,
   * nitidez leve e borda branca. Acento é detalhe pequeno — sem
   * ampliar, til, cedilha e acento agudo somem ou viram outra letra.
   * Se a preparação falhar, segue com o arquivo original: preparar é
   * melhoria de leitura, não requisito.
   */
  private async prepareInput(inputPath: string, directory: string, image: Buffer): Promise<string> {
    const ffmpeg = Bun.which('ffmpeg');
    if (!ffmpeg) return inputPath;
    const dims = imageDimensions(image);
    const maxSide = dims ? Math.max(dims.width, dims.height) : 0;
    const scale = !dims
      ? ''
      : maxSide > MAX_OCR_SIDE
        ? `scale=w='min(iw,${MAX_OCR_SIDE})':h='min(ih,${MAX_OCR_SIDE})':force_original_aspect_ratio=decrease:flags=lanczos,`
        : maxSide <= 1_400
          ? `scale=w='min(iw*2,2200)':h='min(ih*2,2200)':force_original_aspect_ratio=decrease:flags=lanczos,`
          : '';
    const preparedPath = join(directory, 'prepared.png');
    try {
      const proc = Bun.spawn(
        lowPriorityArgv([
          ffmpeg, '-y', '-nostdin', '-hide_banner', '-loglevel', 'error',
          '-threads', String(childThreadCount()), '-protocol_whitelist', 'file', '-i', inputPath,
          '-filter_threads', String(childThreadCount()),
          '-vf',
          `${scale}format=gray,eq=contrast=1.12:brightness=0.01,unsharp=5:5:0.6:5:5:0,pad=iw+48:ih+48:24:24:white`,
          '-frames:v', '1', '-c:v', 'png', '-compression_level', '1', preparedPath
        ]),
        { stdout: 'ignore', stderr: 'ignore', env: childProcessEnv() }
      );
      const timeout = setTimeout(() => proc.kill(), localProcessTimeoutMs());
      timeout.unref?.();
      const exitCode = await proc.exited;
      clearTimeout(timeout);
      return exitCode === 0 ? preparedPath : inputPath;
    } catch {
      return inputPath;
    }
  }
}

export const OcrService = new OcrServiceImpl();
