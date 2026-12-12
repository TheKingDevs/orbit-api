import { describe, expect, test } from 'bun:test';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { CanvasService } from '@services/canvas.service';

async function decodePng(buffer: Buffer) {
  const image = await loadImage(buffer);
  const canvas = createCanvas(image.width, image.height);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(image, 0, 0);
  return { width: image.width, height: image.height, ctx };
}

describe('CanvasService (@napi-rs/canvas)', () => {
  test('Deve renderizar Título e Subtítulo padrão com sucesso', async () => {
    const buffer = await CanvasService.generateWelcomeCard({
      username: 'Ornit',
      avatarUrl: undefined,
      bgUrl: undefined
    });
    expect(buffer).toBeInstanceOf(Buffer);
    expect(buffer.length).toBeGreaterThan(0);
  });

  test('sem foto informada, usa avatar padrão com a inicial do username', async () => {
    const buffer = await CanvasService.generateWelcomeCard({
      username: 'Maria',
      avatarUrl: undefined,
      bgUrl: undefined
    });

    // PNG válido, nas dimensões reais do cartão.
    expect(Array.from(buffer.subarray(0, 8))).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const { width, height, ctx } = await decodePng(buffer);
    expect(width).toBe(800);
    expect(height).toBe(300);

    // Topo do círculo do avatar (centro 140,150, raio 70): preenchimento
    // padrão #334155, sem nenhuma foto carregada.
    const [r, g, b, a] = Array.from(ctx.getImageData(140, 92, 1, 1).data);
    expect([r, g, b]).toEqual([0x33, 0x41, 0x55]);
    expect(a).toBe(255);

    // A inicial é desenhada em branco (#f8fafc) dentro do círculo.
    const region = ctx.getImageData(90, 100, 100, 100).data;
    let whitePixels = 0;
    for (let i = 0; i < region.length; i += 4) {
      if (region[i] > 240 && region[i + 1] > 240 && region[i + 2] > 240) whitePixels++;
    }
    expect(whitePixels).toBeGreaterThan(50);
  });

  test('avatar padrão muda com a inicial do username', async () => {
    const maria = await CanvasService.generateWelcomeCard({
      username: 'Maria',
      avatarUrl: undefined,
      bgUrl: undefined
    });
    const joao = await CanvasService.generateWelcomeCard({
      username: 'Joao',
      avatarUrl: undefined,
      bgUrl: undefined
    });
    expect(maria.equals(joao)).toBe(false);
  });

  test('cartão de despedida sem foto também usa o avatar padrão', async () => {
    const buffer = await CanvasService.generateGoodbyeCard({
      username: 'Maria',
      avatarUrl: undefined,
      bgUrl: undefined
    });
    const { width, height, ctx } = await decodePng(buffer);
    expect(width).toBe(800);
    expect(height).toBe(300);
    const [r, g, b] = Array.from(ctx.getImageData(140, 92, 1, 1).data);
    expect([r, g, b]).toEqual([0x33, 0x41, 0x55]);
  });
});
