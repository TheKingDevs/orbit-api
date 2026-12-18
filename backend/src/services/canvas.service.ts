import { createCanvas, loadImage } from '@napi-rs/canvas';
import { markCacheHit } from '@utils/cacheHit.util';
import { ICanvasService } from '@interface/ICanvas';
import { FfmpegOptions, FfmpegService, ImageSource } from '@services/ffmpeg.service';
import { CanvasDTO } from '@apptypes/canvas.type';
import { StickerEffect } from '@apptypes/sticker.type';
import { FontUtil } from '@utils/font.util';
import { Logger } from '@utils/logger';
import { fetchSafeUrl } from '@utils/urlSecurity.util';
import { runHeavyWork } from '@utils/heavyWork.util';
import { InFlightDedupe, TtlCache, hashParams } from '@utils/ttlCache.util';
import { readBodyWithLimit } from '@utils/responseLimit.util';
import { imageDimensions } from '@utils/imageDims.util';
import { createHash } from 'crypto';
import { WarningError } from '@errors/index';

type FontWeight = 'normal' | 'bold';
const REMOTE_IMAGE_TIMEOUT_MS = 3_000;
const MAX_REMOTE_IMAGE_BYTES = 20 * 1024 * 1024;
// Teto de bytes além do de entradas: imagem grande em cache não pode
// somar centenas de MB numa instância de 512 MB.
const canvasCache = new TtlCache<Buffer>(10 * 60 * 1000, 100, 12 * 1024 * 1024, buffer => buffer.length);
const canvasInFlight = new InFlightDedupe<Buffer>();

export class CanvasService implements ICanvasService {

  /**
   * Imagem pedida que não carrega é erro simples nomeando o campo:
   * cair para o padrão em silêncio entregava um cartão diferente do
   * pedido sem o usuário saber. Sem o campo, o padrão continua.
   */
  private static async loadRequestedImage(url: string | undefined, field: 'avatarUrl' | 'bgUrl') {
    if (!url) return null;
    try {
      return await this.loadRemoteImage(url);
    } catch {
      throw new WarningError(
        `Não foi possível carregar a imagem de "${field}". Confira se o link é público e tente novamente.`,
        422
      );
    }
  }

  static async generateWelcomeCard(dto: CanvasDTO): Promise<Buffer> {
    const cacheKey = `welcome:${hashParams(dto)}`;
    const cached = canvasCache.get(cacheKey);
    if (cached) { markCacheHit(); return cached; }

    return canvasInFlight.run(cacheKey, async () => {
      const result = await runHeavyWork(1, () => this.generateWelcomeCardInternal(dto));
      canvasCache.set(cacheKey, result);
      return result;
    });
  }

  private static async generateWelcomeCardInternal(dto: CanvasDTO): Promise<Buffer> {
    const width = 800;
    const height = 300;
    const canvas = createCanvas(width, height);
    const ctx = canvas.getContext('2d');

    // Fundo e avatar são buscados em paralelo; cada falha usa o padrão local.
    const bgPromise = this.loadRequestedImage(dto.bgUrl, 'bgUrl');
    const avatarPromise = this.loadRequestedImage(dto.avatarUrl, 'avatarUrl');
    const [bgImg, avatarImage] = await Promise.all([bgPromise, avatarPromise]);

    if (bgImg) {
      ctx.drawImage(bgImg, 0, 0, width, height);
      ctx.fillStyle = 'rgba(15, 23, 42, 0.75)';
      ctx.fillRect(0, 0, width, height);
    } else {
      this.renderDefaultBackground(ctx, width, height, '#0f172a', '#1e1b4b', '#311042');
    }

    ctx.strokeStyle = '#818cf8';
    ctx.lineWidth = 3;
    ctx.strokeRect(15, 15, width - 30, height - 30);

    await this.drawAvatar(ctx, dto, '#c084fc', avatarImage);

    this.drawTextBlock(ctx, dto, {
      accentColor: '#818cf8',
      titleFallback: 'BEM-VINDO AO SERVIDOR!',
      subtitleFallback: 'Esperamos que você se divirta por aqui 🎉',
      subtitleColor: '#94a3b8'
    });

    return canvas.toBuffer('image/png');
  }

  static async generateGoodbyeCard(dto: CanvasDTO): Promise<Buffer> {
    const cacheKey = `goodbye:${hashParams(dto)}`;
    const cached = canvasCache.get(cacheKey);
    if (cached) { markCacheHit(); return cached; }

    return canvasInFlight.run(cacheKey, async () => {
      const result = await runHeavyWork(1, () => this.generateGoodbyeCardInternal(dto));
      canvasCache.set(cacheKey, result);
      return result;
    });
  }

  private static async generateGoodbyeCardInternal(dto: CanvasDTO): Promise<Buffer> {
    const width = 800;
    const height = 300;
    const canvas = createCanvas(width, height);
    const ctx = canvas.getContext('2d');

    const bgPromise = this.loadRequestedImage(dto.bgUrl, 'bgUrl');
    const avatarPromise = this.loadRequestedImage(dto.avatarUrl, 'avatarUrl');
    const [bgImg, avatarImage] = await Promise.all([bgPromise, avatarPromise]);

    if (bgImg) {
      ctx.drawImage(bgImg, 0, 0, width, height);
      ctx.fillStyle = 'rgba(24, 24, 27, 0.75)';
      ctx.fillRect(0, 0, width, height);
    } else {
      this.renderDefaultBackground(ctx, width, height, '#18181b', '#27272a', '#3f3f46');
    }

    ctx.strokeStyle = '#f87171';
    ctx.lineWidth = 3;
    ctx.strokeRect(15, 15, width - 30, height - 30);

    await this.drawAvatar(ctx, dto, '#fb923c', avatarImage);

    this.drawTextBlock(ctx, dto, {
      accentColor: '#f87171',
      titleFallback: 'ADEUS...',
      subtitleFallback: 'Sentiremos sua falta pelo servidor 😢',
      subtitleColor: '#a1a1aa'
    });

    return canvas.toBuffer('image/png');
  }

  static async applyEffects(
    source: ImageSource,
    effects: StickerEffect[] = [],
    options: FfmpegOptions = {}
  ): Promise<Buffer> {
    const sourceHash = typeof source === 'string'
      ? createHash('sha256').update(source).digest('hex')
      : createHash('sha256').update(Buffer.from(source.buffer, source.byteOffset, source.byteLength)).digest('hex');
    const cacheKey = `effects:${hashParams({ sourceHash, effects, options })}`;
    const cached = canvasCache.get(cacheKey);
    if (cached) { markCacheHit(); return cached; }

    return canvasInFlight.run(cacheKey, async () => {
      const result = await FfmpegService.process(source, effects, options);
      canvasCache.set(cacheKey, result);
      return result;
    });
  }

  async generateWelcomeCard(dto: CanvasDTO): Promise<Buffer> {
    return CanvasService.generateWelcomeCard(dto);
  }

  async generateGoodbyeCard(dto: CanvasDTO): Promise<Buffer> {
    return CanvasService.generateGoodbyeCard(dto);
  }

  async applyEffects(
    source: ImageSource,
    effects: StickerEffect[] = [],
    options: FfmpegOptions = {}
  ): Promise<Buffer> {
    return CanvasService.applyEffects(source, effects, options);
  }

  private static async drawAvatar(ctx: any, dto: CanvasDTO, ringColor: string, preloadedAvatar?: unknown): Promise<void> {
    // Quando o avatar já foi buscado em paralelo, usa o resultado (null = falha, usa inicial).
    // `undefined` mantém o caminho antigo (busca aqui) para compatibilidade.
    let avatarImage = preloadedAvatar;

    if (preloadedAvatar === undefined && dto.avatarUrl) {
      try {
        avatarImage = await this.loadRemoteImage(dto.avatarUrl);
      } catch {
        Logger.warning('Falha ao carregar avatar informado.', 'CanvasService');
      }
    }

    if (avatarImage) {
      ctx.save();
      ctx.beginPath();
      ctx.arc(140, 150, 70, 0, Math.PI * 2, true);
      ctx.closePath();
      ctx.clip();
      ctx.drawImage(avatarImage, 70, 80, 140, 140);
      ctx.restore();
    } else {
      const initial = Array.from(dto.username.trim())[0]?.toLocaleUpperCase() || '?';
      ctx.save();
      ctx.beginPath();
      ctx.arc(140, 150, 70, 0, Math.PI * 2);
      ctx.fillStyle = '#334155';
      ctx.fill();
      ctx.fillStyle = '#f8fafc';
      ctx.font = this.getFont(56, 'bold');
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(initial, 140, 150, 110);
      ctx.restore();
    }

    ctx.beginPath();
    ctx.arc(140, 150, 72, 0, Math.PI * 2, true);
    ctx.strokeStyle = ringColor;
    ctx.lineWidth = 4;
    ctx.stroke();
  }

  private static async loadRemoteImage(url: string) {
    const response = await fetchSafeUrl(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; OrbitAPI/2.0)' },
      signal: AbortSignal.timeout(REMOTE_IMAGE_TIMEOUT_MS)
    });

    if (!response.ok) throw new Error(`Falha ao carregar imagem (HTTP ${response.status}).`);
    const contentLength = Number(response.headers.get('content-length') || 0);
    if (contentLength > MAX_REMOTE_IMAGE_BYTES) throw new Error('Imagem excede o limite de 20 MB.');

    const bytes = await readBodyWithLimit(response, MAX_REMOTE_IMAGE_BYTES);
    if (bytes.byteLength > MAX_REMOTE_IMAGE_BYTES) throw new Error('Imagem excede o limite de 20 MB.');
    // O cartão desenha no máximo 800x300: decodificar imagem de
    // dezenas de megapixels só para reduzir no desenho estourava a
    // memória (PNG pequeno de 8000x8000 = +252 MB medidos).
    const dims = imageDimensions(bytes);
    if (dims && (dims.width > 4096 || dims.height > 4096 || dims.width * dims.height > 8 * 1024 * 1024)) {
      throw new Error('Imagem com dimensões grandes demais para o cartão.');
    }
    return loadImage(Buffer.from(bytes));
  }

  private static drawTextBlock(
    ctx: any,
    dto: CanvasDTO,
    options: {
      accentColor: string;
      titleFallback: string;
      subtitleFallback: string;
      subtitleColor: string;
    }
  ): void {
    const startX = 250;
    const maxWidth = 800 - startX - 35;

    const title = (this.pickText(dto.title, dto.titulo) || options.titleFallback).toUpperCase();
    const subtitle = this.pickText(dto.subtitle, dto.subtitulo) || options.subtitleFallback;

    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';

    ctx.fillStyle = options.accentColor;
    const fittedTitle = this.fitText(ctx, title, maxWidth, 24, 'bold', 16);
    ctx.fillText(fittedTitle, startX, 104);

    ctx.fillStyle = '#ffffff';
    const fittedUsername = this.fitText(ctx, dto.username, maxWidth, 44, 'bold', 22);
    ctx.fillText(fittedUsername, startX, 150);

    ctx.fillStyle = options.subtitleColor;
    const fittedSubtitle = this.fitText(ctx, subtitle, maxWidth, 20, 'normal', 13);
    ctx.fillText(fittedSubtitle, startX, 194);
  }

  private static pickText(primary?: string, alias?: string): string | undefined {
    const value = primary && primary.trim().length > 0 ? primary : alias;
    return value && value.trim().length > 0 ? value.trim() : undefined;
  }

  private static fitText(
    ctx: any,
    text: string,
    maxWidth: number,
    size: number,
    weight: FontWeight,
    minSize: number
  ): string {
    let fontSize = size;
    ctx.font = this.getFont(fontSize, weight);

    while (fontSize > minSize && ctx.measureText(text).width > maxWidth) {
      fontSize -= 1;
      ctx.font = this.getFont(fontSize, weight);
    }

    if (ctx.measureText(text).width <= maxWidth) {
      return text;
    }

    const chars = Array.from(text);

    while (chars.length > 1 && ctx.measureText(`${chars.join('')}…`).width > maxWidth) {
      chars.pop();
    }

    return `${chars.join('').trimEnd()}…`;
  }

  private static getFont(size: number, weight: FontWeight = 'normal'): string {
    return FontUtil.getFont(size, weight);
  }

  private static renderDefaultBackground(ctx: any, width: number, height: number, c1: string, c2: string, c3: string) {
    const gradient = ctx.createLinearGradient(0, 0, width, height);
    gradient.addColorStop(0, c1);
    gradient.addColorStop(0.5, c2);
    gradient.addColorStop(1, c3);
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, width, height);
  }
}
