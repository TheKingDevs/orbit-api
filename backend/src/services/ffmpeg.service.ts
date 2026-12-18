import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { DangerError, InvalidParameterError } from '@errors/index';
import { CanvasEffect, ImageFormat, MirrorDirection } from '@apptypes/canvasEffects.type';
import { getTempDir } from '@utils/temp.util';
import { fetchSafeUrl, validateSafeUrl } from '@utils/urlSecurity.util';
import { localProcessTimeoutMs, mediaFetchTimeoutMs } from '@utils/timeout.util';
import { runHeavyWork } from '@utils/heavyWork.util';
import { readBodyWithLimit } from '@utils/responseLimit.util';
import { imageDimensions } from '@utils/imageDims.util';
import { childProcessEnv } from '@utils/subprocess.util';
import { childThreadCount, lowPriorityArgv } from '@utils/cpuBudget.util';

const MAX_INPUT_BYTES = 20 * 1024 * 1024;
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
// Máscara circular de um plano só (alpha), combinada depois: avaliar
// a expressão nos quatro canais por pixel era o efeito mais lento.
const CIRCLE_MASK_FILTER = `geq=lum='if(lte((X-W/2)*(X-W/2)+(Y-H/2)*(Y-H/2),(W/2)*(W/2)),255,0)'`;

export type ImageSource = Buffer | Uint8Array | string;

export interface FfmpegOptions {
  format?: ImageFormat;
  blurRadius?: number;
  pixelSize?: number;
  upscaleFactor?: number;
  mirrorDirection?: MirrorDirection;
  size?: number;
}

class FfmpegServiceImpl {
  async process(
    source: ImageSource,
    effects: CanvasEffect[] = [],
    options: FfmpegOptions = {}
  ): Promise<Buffer> {
    if (typeof source === 'string') {
      return this.processUrl(source, effects, options);
    }

    return this.processBuffer(source, effects, options);
  }

  invert(source: ImageSource, options: FfmpegOptions = {}): Promise<Buffer> {
    return this.process(source, ['invert'], options);
  }

  blur(source: ImageSource, options: FfmpegOptions = {}): Promise<Buffer> {
    return this.process(source, ['blur'], options);
  }

  mirror(source: ImageSource, options: FfmpegOptions = {}): Promise<Buffer> {
    return this.process(source, ['mirror'], options);
  }

  espelhar(source: ImageSource, options: FfmpegOptions = {}): Promise<Buffer> {
    return this.mirror(source, options);
  }

  circle(source: ImageSource, options: FfmpegOptions = {}): Promise<Buffer> {
    return this.process(source, ['circle'], options);
  }

  gray(source: ImageSource, options: FfmpegOptions = {}): Promise<Buffer> {
    return this.process(source, ['gray'], options);
  }

  pixel(source: ImageSource, options: FfmpegOptions = {}): Promise<Buffer> {
    return this.process(source, ['pixel'], options);
  }

  upscale(source: ImageSource, options: FfmpegOptions = {}): Promise<Buffer> {
    return this.process(source, ['upscale'], options);
  }

  async processUrl(
    url: string,
    effects: CanvasEffect[] = [],
    options: FfmpegOptions = {}
  ): Promise<Buffer> {
    const buffer = await this.fetchSource(url);
    return this.processBuffer(buffer, effects, options);
  }

  async processBuffer(
    source: Uint8Array,
    effects: CanvasEffect[] = [],
    options: FfmpegOptions = {}
  ): Promise<Buffer> {
    // Peso 2: processo local de imagem é exclusivo no orçamento
    // padrão — quatro ao mesmo tempo passavam de 1 GB medidos.
    return runHeavyWork(2, () => this.processBufferInternal(source, effects, options));
  }

  private async processBufferInternal(
    source: Uint8Array,
    effects: CanvasEffect[] = [],
    options: FfmpegOptions = {}
  ): Promise<Buffer> {
    if (source.byteLength === 0) {
      throw new InvalidParameterError('A imagem está vazia.');
    }

    if (source.byteLength > MAX_INPUT_BYTES) {
      throw new InvalidParameterError('A imagem excede o limite de 20 MB.');
    }

    // Bomba de pixels: arquivo pequeno pode declarar dimensões
    // enormes e a decodificação aloca o quadro inteiro antes de
    // qualquer escala. Medido: PNG de 1,6 MB em 8000x8000 custou
    // +252 MB ao decodificar. O teto abaixo mantém o quadro em
    // ~64 MB no pior caso.
    const dims = imageDimensions(source);
    if (dims && (dims.width > 8192 || dims.height > 8192 || dims.width * dims.height > 16 * 1024 * 1024)) {
      throw new InvalidParameterError('A imagem é grande demais para processar. Reduza as dimensões e tente novamente.');
    }

    const ffmpeg = Bun.which('ffmpeg');

    if (!ffmpeg) {
      throw new DangerError('Não foi possível processar a imagem agora. Tente novamente mais tarde.');
    }

    const format = options.format ?? 'png';
    const directory = mkdtempSync(join(getTempDir(), 'orbit-image-'));
    const inputPath = join(directory, 'input.bin');
    const outputPath = join(directory, `output.${format}`);

    try {
      writeFileSync(inputPath, source);

      const args = [
        ffmpeg,
        '-y',
        '-nostdin',
        '-hide_banner',
        '-loglevel', 'error',
        // Threads pela cota real de CPU: em instância com fração de
        // CPU, dezenas de threads só disputam a cota e gastam memória.
        '-threads', String(childThreadCount()),
        // Entrada é arquivo local já baixado: nenhum outro protocolo
        // (rede, listas remotas) pode ser aberto pelo demuxer.
        '-protocol_whitelist', 'file',
        '-i', inputPath,
        '-filter_threads', String(childThreadCount()),
        ...this.buildFilterArgs(effects, options)
      ];

      args.push('-frames:v', '1', '-an');

      if (format === 'webp') {
        // Com perda em qualidade alta: o modo sem perda no nível
        // máximo levava segundos em foto e gerava arquivo maior, sem
        // ganho visível para figurinha/imagem de efeito.
        args.push(
          '-c:v', 'libwebp',
          '-lossless', '0',
          '-q:v', '90',
          '-compression_level', '4',
          '-pix_fmt', 'yuva420p'
        );
      } else {
        // Nível 3 comprime bem mais rápido que o padrão (6) com
        // arquivo um pouco maior: velocidade primeiro.
        args.push('-c:v', 'png', '-compression_level', '3', '-pix_fmt', 'rgba');
      }

      args.push(outputPath);

      const proc = Bun.spawn(lowPriorityArgv(args), {
        stdout: 'ignore',
        stderr: 'pipe',
        env: childProcessEnv()
      });

      let timedOut = false;
      const timeout = setTimeout(() => {
        timedOut = true;
        proc.kill();
      }, localProcessTimeoutMs());
      timeout.unref?.();

      await new Response(proc.stderr).text();
      const exitCode = await proc.exited;
      clearTimeout(timeout);

      if (timedOut) {
        throw new DangerError('O processamento da imagem excedeu o tempo limite.', 504);
      }

      if (exitCode !== 0) {
        throw new InvalidParameterError(
          'Não foi possível processar a imagem.',
          [{ field: 'file', message: 'O arquivo enviado não é uma imagem válida.' }]
        );
      }

      const outputFile = Bun.file(outputPath);
      if (outputFile.size > MAX_INPUT_BYTES) {
        throw new InvalidParameterError('A imagem processada excede o limite de 20 MB.');
      }
      const output = Buffer.from(await outputFile.arrayBuffer());

      if (output.length === 0) {
        throw new DangerError('Não foi possível processar esta imagem. Tente com outra imagem.');
      }

      return output;
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }

  private buildFilterArgs(effects: CanvasEffect[], options: FfmpegOptions): string[] {
    const filters = this.buildFilterList(effects, options);
    const circleAt = filters.indexOf('__circle__');
    if (circleAt === -1) {
      return filters.length ? ['-vf', filters.join(',')] : [];
    }
    const before = filters.slice(0, circleAt);
    const after = filters.slice(circleAt + 1).filter(filter => filter !== '__circle__');
    const graph = [
      `[0:v]${before.length ? `${before.join(',')},` : ''}format=rgba,split[main][alpha]`,
      `[alpha]format=gray,${CIRCLE_MASK_FILTER}[mask]`,
      `[main][mask]alphamerge${after.length ? `,${after.join(',')}` : ''}[out]`
    ].join(';');
    return ['-filter_complex', graph, '-map', '[out]'];
  }

  private buildFilterList(effects: CanvasEffect[], options: FfmpegOptions): string[] {
    const filters: string[] = [];
    const size = options.size;

    // Teto de dimensões antes de qualquer efeito: imagem pequena em
    // bytes pode declarar dimensões enormes (bomba de pixels) e o
    // upscale multiplicaria isso.
    if (!size) {
      // Teto de 2048: efeito em 4096px custou 391 MB de pico no
      // processo filho medido; em 2048 foram 160 MB, com a mesma
      // leitura visual para sticker/cartão.
      filters.push(`scale=w='min(iw,2048)':h='min(ih,2048)':force_original_aspect_ratio=decrease`);
    }

    if (size) {
      filters.push(`scale=${size}:${size}:force_original_aspect_ratio=decrease:flags=lanczos`);
      filters.push(`pad=${size}:${size}:(ow-iw)/2:(oh-ih)/2:color=0x00000000`);
    }

    for (const effect of effects) {
      switch (effect) {
        case 'invert':
          filters.push('negate');
          break;
        case 'blur':
          filters.push(`gblur=sigma=${Math.min(50, Math.max(0.1, options.blurRadius ?? 8))}`);
          break;
        case 'mirror':
          if (options.mirrorDirection === 'vertical') {
            filters.push('vflip');
          } else if (options.mirrorDirection === 'both') {
            filters.push('hflip');
            filters.push('vflip');
          } else {
            filters.push('hflip');
          }
          break;
        case 'circle':
          filters.push(`crop='min(iw,ih)':'min(iw,ih)'`);
          filters.push('__circle__');
          break;
        case 'gray':
          filters.push('hue=s=0');
          break;
        case 'pixel':
          filters.push(this.pixelFilter(options.pixelSize ?? 16));
          break;
        case 'upscale': {
          const factor = Math.min(4, Math.max(1.1, options.upscaleFactor ?? 2));
          filters.push(`scale=w='min(trunc(iw*${factor}),2048)':h='min(trunc(ih*${factor}),2048)':flags=lanczos`);
          break;
        }
      }
    }

    return filters;
  }

  private pixelFilter(size: number): string {
    const block = Math.min(128, Math.max(2, Math.round(size)));
    return [
      `scale=w='max(1,trunc(iw/${block}))':h='max(1,trunc(ih/${block}))':flags=neighbor`,
      `scale=w='iw*${block}':h='ih*${block}':flags=neighbor`
    ].join(',');
  }

  private async fetchSource(source: string): Promise<Uint8Array> {
    if (source.startsWith('data:')) {
      return this.decodeDataUrl(source);
    }

    const validated = validateSafeUrl(source, { fieldName: 'url' });

    let response: Response;

    try {
      response = await fetchSafeUrl(validated, {
        headers: {
          'User-Agent': USER_AGENT,
          'Accept': 'image/*,*/*;q=0.8'
        },
        signal: AbortSignal.timeout(mediaFetchTimeoutMs())
      });
    } catch (error: any) {
      throw new DangerError('Não foi possível baixar a imagem deste link. Confira o link e tente novamente.', 502);
    }

    if (!response.ok) {
      throw new DangerError('Não foi possível baixar a imagem deste link. Confira o link e tente novamente.', 502);
    }

    const contentType = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();

    if (contentType && !contentType.startsWith('image/') && contentType !== 'application/octet-stream') {
      throw new InvalidParameterError('O link informado não aponta para uma imagem.');
    }

    const contentLength = Number(response.headers.get('content-length') || 0);

    if (contentLength > MAX_INPUT_BYTES) {
      throw new InvalidParameterError('A imagem excede o limite de 20 MB.');
    }

    const buffer = await readBodyWithLimit(response, MAX_INPUT_BYTES);

    if (buffer.byteLength > MAX_INPUT_BYTES) {
      throw new InvalidParameterError('A imagem excede o limite de 20 MB.');
    }

    return buffer;
  }

  private decodeDataUrl(source: string): Uint8Array {
    const match = /^data:[^;]+;base64,(.+)$/is.exec(source);

    if (!match) {
      throw new InvalidParameterError('Data URL de imagem inválida.');
    }

    try {
      const buffer = Buffer.from(match[1], 'base64');

      if (buffer.byteLength > MAX_INPUT_BYTES) {
        throw new InvalidParameterError('A imagem excede o limite de 20 MB.');
      }

      return new Uint8Array(buffer);
    } catch (error: any) {
      if (error instanceof InvalidParameterError) throw error;
      throw new InvalidParameterError('Data URL de imagem inválida.');
    }
  }

}

export const FfmpegService = new FfmpegServiceImpl();
