import { createCanvas, SKRSContext2D } from '@napi-rs/canvas';
import { markCacheHit } from '@utils/cacheHit.util';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { DangerError } from '@errors/index';
import { ITtpService } from '@interface/ITtp';
import { TtpDTO } from '@apptypes/ttp.type';
import { FontUtil } from '@utils/font.util';
import { getTempDir } from '@utils/temp.util';
import { localProcessTimeoutMs } from '@utils/timeout.util';
import { runHeavyWork } from '@utils/heavyWork.util';
import { InFlightDedupe, TtlCache, hashParams } from '@utils/ttlCache.util';
import { childProcessEnv } from '@utils/subprocess.util';
import { childThreadCount, lowPriorityArgv } from '@utils/cpuBudget.util';

const ttpCache = new TtlCache<Buffer>(10 * 60 * 1000, 100, 8 * 1024 * 1024, buffer => buffer.length);
const ttpInFlight = new InFlightDedupe<Buffer>();

const WIDTH = 512;
const HEIGHT = 512;
const PADDING = 40;
const MAX_LINES = 8;

interface TextLayout {
  fontSize: number;
  lineHeight: number;
  lines: string[];
  lineWidths: number[];
  maxWidth: number;
}

class TtpServiceImpl implements ITtpService {
  private segmenter = new Intl.Segmenter('pt', { granularity: 'grapheme' });

  async generateTtp(dto: TtpDTO): Promise<Buffer> {
    const cacheKey = `ttp:${hashParams(dto)}`;
    const cached = ttpCache.get(cacheKey);
    if (cached) { markCacheHit(); return cached; }

    return ttpInFlight.run(cacheKey, async () => runHeavyWork(1, async () => {
      const canvas = createCanvas(WIDTH, HEIGHT);
      const ctx = canvas.getContext('2d');
      const text = this.normalizeText(dto.text);
      const layout = this.layoutText(ctx, text, WIDTH - PADDING * 2, HEIGHT - PADDING * 2, dto.fontSize);

      this.fillBackground(ctx, dto.backgroundColor);
      this.drawStaticText(ctx, layout, dto);

      const result = canvas.toBuffer('image/png');
      ttpCache.set(cacheKey, result);
      return result;
    }));
  }

  async generateAttp(dto: TtpDTO): Promise<Buffer> {
    const cacheKey = `attp:${hashParams(dto)}`;
    const cached = ttpCache.get(cacheKey);
    if (cached) { markCacheHit(); return cached; }

    return ttpInFlight.run(cacheKey, async () => {
      const result = await runHeavyWork(2, () => this.generateAttpInternal(dto));
      ttpCache.set(cacheKey, result);
      return result;
    });
  }

  private async generateAttpInternal(dto: TtpDTO): Promise<Buffer> {
    const ffmpeg = Bun.which('ffmpeg');

    if (!ffmpeg) {
      throw new DangerError('Não foi possível gerar o sticker agora. Tente novamente mais tarde.');
    }

    const frameCount = Math.max(2, Math.round(dto.duration * dto.fps));
    const directory = mkdtempSync(join(getTempDir(), 'orbit-attp-'));
    const layout = this.layoutText(
      createCanvas(WIDTH, HEIGHT).getContext('2d'),
      this.normalizeText(dto.text),
      WIDTH - PADDING * 2,
      HEIGHT - PADDING * 2 - 16,
      dto.fontSize
    );

    // Fundo + brilho fixo pré-renderizados uma vez: redesenhar o
    // gradiente em cada quadro era trabalho repetido idêntico.
    const background = createCanvas(WIDTH, HEIGHT);
    const backgroundCtx = background.getContext('2d');
    this.fillBackground(backgroundCtx, dto.backgroundColor);
    this.drawAnimatedGlow(backgroundCtx, 0);

    try {
      // Quadros em fluxo direto para o codificador: acumular todos em
      // memória custava 1 MB por quadro (8s a 20fps = ~160 MB).
      return await this.encodeGif(directory, ffmpeg, dto.fps, async writeFrame => {
        for (let frame = 0; frame < frameCount; frame += 1) {
          const canvas = createCanvas(WIDTH, HEIGHT);
          const ctx = canvas.getContext('2d');
          const progress = frame / frameCount;
          ctx.drawImage(background, 0, 0);
          this.drawAnimatedText(ctx, layout, dto, progress);
          await writeFrame(canvas.data());
        }
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }

  private normalizeText(text: string): string {
    return text
      .replace(/\r\n?/g, '\n')
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  private layoutText(
    ctx: SKRSContext2D,
    text: string,
    maxWidth: number,
    maxHeight: number,
    preferredSize?: number
  ): TextLayout {
    const startSize = Math.min(preferredSize ?? 72, 110);
    const minSize = 16;
    // Maior tamanho que cabe, por busca binária: testar tamanho a
    // tamanho (72, 71, 70...) refazia a quebra de linhas dezenas de
    // vezes para texto longo. "Cabe" é monotônico no tamanho na
    // prática; o resultado é conferido e, se não couber, cai para a
    // varredura descendente a partir dele.
    const fits = (fontSize: number): string[] | undefined => {
      ctx.font = FontUtil.getFont(fontSize, 'bold');
      const lines = this.wrapText(ctx, text, maxWidth);
      const lineHeight = Math.ceil(fontSize * 1.2);
      return lines.length <= MAX_LINES && lines.length * lineHeight <= maxHeight ? lines : undefined;
    };

    let low = minSize;
    let high = startSize;
    let best: { fontSize: number; lines: string[] } | undefined;
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      const lines = fits(mid);
      if (lines) {
        best = { fontSize: mid, lines };
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    if (best) {
      ctx.font = FontUtil.getFont(best.fontSize, 'bold');
      return this.buildLayout(ctx, best.lines, best.fontSize, Math.ceil(best.fontSize * 1.2));
    }

    ctx.font = FontUtil.getFont(minSize, 'bold');
    const lineHeight = Math.ceil(minSize * 1.2);
    const lines = this.wrapText(ctx, text, maxWidth);
    const maxLines = Math.max(1, Math.min(MAX_LINES, Math.floor(maxHeight / lineHeight)));
    const visibleLines = lines.slice(0, maxLines);

    if (visibleLines.length < lines.length) {
      visibleLines[visibleLines.length - 1] = this.ellipsize(
        ctx,
        visibleLines[visibleLines.length - 1],
        maxWidth
      );
    }

    return this.buildLayout(ctx, visibleLines, minSize, lineHeight);
  }

  private buildLayout(ctx: SKRSContext2D, lines: string[], fontSize: number, lineHeight: number): TextLayout {
    const lineWidths = lines.map(line => ctx.measureText(line).width);

    return {
      fontSize,
      lineHeight,
      lines,
      lineWidths,
      maxWidth: Math.max(0, ...lineWidths)
    };
  }

  private wrapText(ctx: SKRSContext2D, text: string, maxWidth: number): string[] {
    const lines: string[] = [];

    for (const paragraph of text.split('\n')) {
      if (!paragraph.trim()) {
        lines.push('');
        continue;
      }

      let current = '';

      for (const word of paragraph.split(' ')) {
        const candidate = current ? `${current} ${word}` : word;

        if (ctx.measureText(candidate).width <= maxWidth) {
          current = candidate;
          continue;
        }

        if (current) {
          lines.push(current);
          current = '';
        }

        if (ctx.measureText(word).width <= maxWidth) {
          current = word;
          continue;
        }

        for (const piece of this.segment(word)) {
          const next = current + piece;

          if (current && ctx.measureText(next).width > maxWidth) {
            lines.push(current);
            current = piece;
          } else {
            current = next;
          }
        }
      }

      if (current) lines.push(current);
    }

    return lines.length > 0 ? lines : [''];
  }

  private ellipsize(ctx: SKRSContext2D, line: string, maxWidth: number): string {
    const chars = this.segment(line);
    let value = line;

    while (chars.length > 1 && ctx.measureText(`${value}…`).width > maxWidth) {
      chars.pop();
      value = chars.join('').trimEnd();
    }

    return `${value}…`;
  }

  private fillBackground(ctx: SKRSContext2D, color: string): void {
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, WIDTH, HEIGHT);
  }

  private drawStaticText(ctx: SKRSContext2D, layout: TextLayout, dto: TtpDTO): void {
    ctx.save();
    ctx.font = FontUtil.getFont(layout.fontSize, 'bold');
    ctx.fillStyle = dto.textColor;
    ctx.textAlign = dto.position;
    ctx.textBaseline = 'middle';

    const x = this.anchorX(dto.position);
    const startY = HEIGHT / 2 - ((layout.lines.length - 1) * layout.lineHeight) / 2;

    layout.lines.forEach((line, index) => {
      ctx.fillText(line, x, startY + index * layout.lineHeight);
    });

    ctx.restore();
  }

  private drawAnimatedGlow(ctx: SKRSContext2D, progress: number): void {
    const phase = progress * Math.PI * 2;
    const x = WIDTH / 2 + Math.cos(phase) * WIDTH * 0.3;
    const y = HEIGHT / 2 + Math.sin(phase * 1.7) * HEIGHT * 0.22;
    const radius = Math.max(WIDTH, HEIGHT) * 0.7;
    const gradient = ctx.createRadialGradient(x, y, 0, x, y, radius);

    gradient.addColorStop(0, 'rgba(255, 255, 255, 0.12)');
    gradient.addColorStop(0.45, 'rgba(255, 255, 255, 0.045)');
    gradient.addColorStop(1, 'rgba(255, 255, 255, 0)');

    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, WIDTH, HEIGHT);
  }

  private drawAnimatedText(ctx: SKRSContext2D, layout: TextLayout, dto: TtpDTO, progress: number): void {
    ctx.save();
    ctx.font = FontUtil.getFont(layout.fontSize, 'bold');
    ctx.textBaseline = 'middle';

    const phase = progress * Math.PI * 2;
    const startY = HEIGHT / 2 - ((layout.lines.length - 1) * layout.lineHeight) / 2;

    if (dto.effect === 'zoomin') {
      const scale = 0.2 + progress * 0.8;
      const blockCenterX = this.blockCenterX(dto.position, layout.maxWidth);
      ctx.translate(blockCenterX, HEIGHT / 2);
      ctx.scale(scale, scale);
      ctx.translate(-blockCenterX, -HEIGHT / 2);
      ctx.globalAlpha = progress;
    }

    if (dto.effect === 'pulse' || dto.effect === 'glow') {
      const scale = 1 + Math.sin(phase) * 0.035;
      const blockCenterX = this.blockCenterX(dto.position, layout.maxWidth);
      ctx.translate(blockCenterX, HEIGHT / 2);
      ctx.scale(scale, scale);
      ctx.translate(-blockCenterX, -HEIGHT / 2);
    }

    if (dto.effect === 'glow') {
      ctx.shadowColor = dto.textColor;
      ctx.shadowBlur = 12 + (Math.sin(phase) + 1) * 14;
    }

    if (dto.effect === 'wave') {
      this.drawWaveText(ctx, layout, dto, phase, startY);
    } else if (dto.effect === 'typing') {
      this.drawTypingText(ctx, layout, dto, progress, startY);
    } else {
      ctx.fillStyle = dto.effect === 'rainbow'
        ? `hsl(${Math.round(progress * 360)}, 90%, 64%)`
        : dto.textColor;
      ctx.textAlign = dto.position;

      const x = this.anchorX(dto.position);

      layout.lines.forEach((line, index) => {
        ctx.fillText(line, x, startY + index * layout.lineHeight);
      });
    }

    ctx.restore();
  }

  private drawWaveText(
    ctx: SKRSContext2D,
    layout: TextLayout,
    dto: TtpDTO,
    phase: number,
    startY: number
  ): void {
    ctx.fillStyle = dto.textColor;
    ctx.textAlign = 'left';

    let characterIndex = 0;

    layout.lines.forEach((line, lineIndex) => {
      const chars = this.segment(line);
      let x = this.lineStartX(layout.lineWidths[lineIndex], dto.position);
      const y = startY + lineIndex * layout.lineHeight;

      chars.forEach(char => {
        const offset = Math.sin(phase + characterIndex * 0.55) * 8;
        ctx.fillText(char, x, y + offset);
        x += ctx.measureText(char).width;
        characterIndex += 1;
      });
    });
  }

  private drawTypingText(
    ctx: SKRSContext2D,
    layout: TextLayout,
    dto: TtpDTO,
    progress: number,
    startY: number
  ): void {
    const totalCharacters = layout.lines.reduce((total, line) => total + this.segment(line).length, 0);
    const typingProgress = Math.min(1, progress / 0.75);
    let remaining = Math.ceil(totalCharacters * typingProgress);

    ctx.fillStyle = dto.textColor;
    ctx.textAlign = 'left';

    layout.lines.forEach((line, lineIndex) => {
      const chars = this.segment(line);
      const visible = Math.max(0, Math.min(chars.length, remaining));
      const visibleText = chars.slice(0, visible).join('');
      const startX = this.lineStartX(layout.lineWidths[lineIndex], dto.position);
      const y = startY + lineIndex * layout.lineHeight;

      ctx.fillText(visibleText, startX, y);

      if (lineIndex === layout.lines.length - 1 && (visible < chars.length || Math.floor(progress * 10) % 2 === 0)) {
        const cursorX = startX + ctx.measureText(visibleText).width + 3;
        const cursorWidth = Math.max(2, layout.fontSize * 0.08);
        ctx.fillRect(cursorX, y - layout.fontSize * 0.55, cursorWidth, layout.fontSize * 1.1);
      }

      remaining -= visible;
    });
  }

  private anchorX(position: 'left' | 'center' | 'right'): number {
    if (position === 'left') return PADDING;
    if (position === 'right') return WIDTH - PADDING;
    return WIDTH / 2;
  }

  private lineStartX(lineWidth: number, position: 'left' | 'center' | 'right'): number {
    if (position === 'left') return PADDING;
    if (position === 'right') return WIDTH - PADDING - lineWidth;
    return (WIDTH - lineWidth) / 2;
  }

  private blockCenterX(position: 'left' | 'center' | 'right', blockWidth: number): number {
    return this.lineStartX(blockWidth, position) + blockWidth / 2;
  }

  private segment(value: string): string[] {
    return Array.from(this.segmenter.segment(value), part => part.segment);
  }

  private async encodeGif(
    directory: string,
    ffmpeg: string,
    fps: number,
    produceFrames: (writeFrame: (frame: Buffer) => Promise<void>) => Promise<void>
  ): Promise<Buffer> {
    const output = join(directory, 'output.gif');
    // Quadros crus por pipe: sem codificar/decodificar PNG de cada
    // quadro (era a maior parte do tempo) e com paleta de 128 cores,
    // suficiente para texto sobre fundo sólido.
    const proc = Bun.spawn(
      lowPriorityArgv([
        ffmpeg,
        '-y',
        '-nostdin',
        '-hide_banner',
        '-loglevel', 'error',
        '-threads', String(childThreadCount()),
        '-protocol_whitelist', 'pipe',
        '-f', 'rawvideo',
        '-pix_fmt', 'rgba',
        '-s', `${WIDTH}x${HEIGHT}`,
        '-framerate', String(fps),
        '-i', 'pipe:0',
        '-filter_threads', String(childThreadCount()),
        '-vf', 'split[s0][s1];[s0]palettegen=max_colors=128:stats_mode=diff[p];[s1][p]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle',
        '-loop', '0',
        output
      ]),
      {
        stdin: 'pipe',
        stdout: 'ignore',
        stderr: 'pipe',
        env: childProcessEnv()
      }
    );

    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      proc.kill();
    }, localProcessTimeoutMs());
    timeout.unref?.();

    const stderrPromise = new Response(proc.stderr).text();
    try {
      await produceFrames(async frame => {
        proc.stdin.write(frame);
        // Espera o codificador consumir antes de renderizar o próximo
        // quadro: sem isso, o pipe acumula quadros em memória.
        await proc.stdin.flush();
      });
    } finally {
      await Promise.resolve(proc.stdin.end()).catch(() => undefined);
    }
    await stderrPromise;
    const exitCode = await proc.exited;
    clearTimeout(timeout);

    if (timedOut) {
      throw new DangerError('A geração do GIF excedeu o tempo limite.', 504);
    }

    if (exitCode !== 0) {
      throw new DangerError('Não foi possível gerar o sticker animado. Tente novamente.');
    }

    return Buffer.from(await Bun.file(output).arrayBuffer());
  }
}

export const TtpService = new TtpServiceImpl();
