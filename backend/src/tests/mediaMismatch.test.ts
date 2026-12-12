import { describe, expect, test } from 'bun:test';
import { isMediaTypeMismatch, mediaTypeMismatch } from '@utils/mediaMismatch.util';
import { parsePinterestPin } from '@utils/pinterestPin.util';
import { filterMediaKind, normalizeThreadsResponse, normalizeTwitterResponse } from '@services/btchDownloader.service';
import { cobaltService } from '@services/cobalt.service';

describe('Erro de tipo incompatível', () => {
  test('mensagem direta em português com status 422', () => {
    const image = mediaTypeMismatch('image');
    expect(image.statusCode).toBe(422);
    expect(image.message).toBe('Esta publicação é uma imagem. Use type=image.');
    expect(mediaTypeMismatch('video').message).toBe('Esta publicação é um vídeo. Use type=video.');
    expect(mediaTypeMismatch('gif').message).toBe('Esta publicação é um gif. Use type=gif.');
    expect(isMediaTypeMismatch(image)).toBe(true);
  });

  test('orientação alternativa para endpoint dedicado', () => {
    expect(mediaTypeMismatch('image', 'Use o endpoint de imagens do TikTok.').message)
      .toBe('Esta publicação é uma imagem. Use o endpoint de imagens do TikTok.');
  });

  test('Threads: imagem pedida como vídeo é 422, não erro genérico', () => {
    try {
      normalizeThreadsResponse(
        { status: true, type: 'image', image: 'https://cdn.example/foto.jpg' },
        'video'
      );
      throw new Error('deveria ter lançado');
    } catch (error: any) {
      expect(error.statusCode).toBe(422);
      expect(error.message).toBe('Esta publicação é uma imagem. Use type=image.');
    }
  });

  test('Threads: vídeo pedido como imagem é 422', () => {
    try {
      normalizeThreadsResponse(
        { status: true, type: 'video', video: 'https://cdn.example/video.mp4' },
        'image'
      );
      throw new Error('deveria ter lançado');
    } catch (error: any) {
      expect(error.statusCode).toBe(422);
      expect(error.message).toBe('Esta publicação é um vídeo. Use type=video.');
    }
  });

  test('X/Twitter: foto pedida como vídeo é 422', () => {
    try {
      normalizeTwitterResponse(
        { url: [{ type: 'image', url: 'https://pbs.twimg.com/media/foto.jpg' }] },
        'video'
      );
      throw new Error('deveria ter lançado');
    } catch (error: any) {
      expect(error.statusCode).toBe(422);
      expect(error.message).toContain('Use type=image.');
    }
  });

  test('publicação sem mídia é 422 próprio', () => {
    try {
      filterMediaKind([], 'video', 'Threads');
      throw new Error('deveria ter lançado');
    } catch (error: any) {
      expect(error.statusCode).toBe(422);
      expect(error.message).toBe('Esta publicação não contém mídia.');
    }
  });

  test('picker só com foto não substitui vídeo (e vice-versa)', () => {
    const photos = [{ type: 'photo' as const, url: 'https://example.com/a.jpg' }];
    const videos = [{ type: 'video' as const, url: 'https://example.com/b.mp4' }];
    expect(cobaltService.pickItem(photos, 'video')).toBeUndefined();
    expect(cobaltService.pickItem(videos, 'photo')).toBeUndefined();
    // Gif e vídeo se substituem: a animação costuma vir como vídeo curto.
    expect(cobaltService.pickItem(videos, 'gif')?.url).toBe('https://example.com/b.mp4');
  });
});

describe('Leitura do pin do Pinterest', () => {
  const pinPage = (pin: Record<string, unknown>) =>
    `<html><head><meta content="https://i.pinimg.com/736x/aa/bb/cc.jpg" property="og:image"/></head>` +
    `<body><script>{"pins":{"123456789":${JSON.stringify(pin)}}}</script></body></html>`;

  test('pin de imagem: original jpg, sem vídeo', () => {
    const pin = parsePinterestPin(pinPage({
      images: { orig: { url: 'https://i.pinimg.com/originals/aa/bb/cc.jpg' } },
      videos: null
    }));
    expect(pin.imageUrl).toBe('https://i.pinimg.com/originals/aa/bb/cc.jpg');
    expect(pin.videoUrl).toBeUndefined();
    expect(pin.gifUrl).toBeUndefined();
  });

  test('pin animado: MP4 da animação, capa separada', () => {
    const pin = parsePinterestPin(pinPage({
      images: { orig: { url: 'https://i.pinimg.com/originals/aa/bb/cc.jpg' } },
      videos: {
        video_list: {
          V_HLSV3_MOBILE: { url: 'https://v1.pinimg.com/videos/iht/hls/aa/bb/cc.m3u8', width: 720, duration: 14367 },
          V_720P: { url: 'https://v1.pinimg.com/videos/mc/720p/aa/bb/cc.mp4', width: 720, duration: 14367 }
        }
      }
    }));
    expect(pin.videoUrl).toBe('https://v1.pinimg.com/videos/mc/720p/aa/bb/cc.mp4');
    expect(pin.videoDuration).toBe(14);
    expect(pin.imageUrl).toContain('/originals/');
  });

  test('pin com gif original', () => {
    const pin = parsePinterestPin(pinPage({
      images: { orig: { url: 'https://i.pinimg.com/originals/aa/bb/cc.gif' } },
      videos: null
    }));
    expect(pin.gifUrl).toBe('https://i.pinimg.com/originals/aa/bb/cc.gif');
    expect(pin.imageUrl).toBeUndefined();
  });

  test('sem objeto do pin: og:image em qualquer ordem de atributos', () => {
    const pin = parsePinterestPin(
      '<meta content="https://i.pinimg.com/736x/aa/bb/cc.jpg" data-app="true" name="og:image" property="og:image"/>'
    );
    expect(pin.imageUrl).toBe('https://i.pinimg.com/originals/aa/bb/cc.jpg');
  });
});
