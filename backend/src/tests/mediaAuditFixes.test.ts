import { afterEach, describe, expect, test } from 'bun:test';
import { parsePinterestPin } from '@utils/pinterestPin.util';
import { clearTikTokImagesCache, devWorldBRService } from '@services/devworldbr.service';
import { handleRouteError } from '@middlewares/errorHandler';
import { WarningError, DangerError } from '@errors/index';
import { downloadPlayAudioRoute } from '@routes/api/download/play_audio';
import { downloadPlayVideoRoute } from '@routes/api/download/play_video';
import { extractorFailureReason } from '@services/ytdlp.service';
import { db } from '@utils/db.util';

const apiKey = db.getAllUsers().find(u => u.role === 'public')?.apiKey || process.env.PUBLIC_API_KEY || 'public-token';
const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearTikTokImagesCache();
});

describe('Pinterest: formato atual da página do pin', () => {
  const currentPage = (pin: Record<string, unknown>, extra = '') =>
    `<html><head><meta content="https://i.pinimg.com/736x/aa/bb/cc.jpg" property="og:image"/></head>` +
    `<body>${extra}<script>{"data":{"v3GetPinQueryv2":{"__typename":"PinResponse","data":${JSON.stringify(pin)}}}}</script></body></html>`;

  test('pin de vídeo em páginas: MP4 progressivo, confirmado', () => {
    const pin = parsePinterestPin(currentPage({
      entityId: '111',
      seoTitle: 'Vídeo de teste',
      images_orig: { url: 'https://i.pinimg.com/originals/aa/bb/cc.jpg' },
      videos: null,
      storyPinData: {
        pages: [{
          blocks: [{
            __typename: 'StoryPinVideoBlock',
            videoDataV2: {
              videoList: {
                vHLSV3MOBILE: {
                  url: 'https://v1.pinimg.com/videos/iht/hls/aa/bb/cc.m3u8',
                  width: 576, height: 1024, duration: 6566
                }
              },
              videoList720P: {
                v720P: {
                  url: 'https://v1.pinimg.com/videos/mc/720p/aa/bb/cc.mp4',
                  width: 576, height: 1024, duration: 6566
                }
              }
            }
          }]
        }]
      }
    }));
    expect(pin.confirmed).toBe(true);
    expect(pin.videoUrl).toBe('https://v1.pinimg.com/videos/mc/720p/aa/bb/cc.mp4');
    expect(pin.videoIsHls).toBe(false);
    expect(pin.videoDuration).toBe(7);
    expect(pin.imageUrl).toContain('/originals/');
  });

  test('pin de vídeo só com lista HLS: marca como lista, não arquivo', () => {
    const pin = parsePinterestPin(currentPage({
      entityId: '112',
      images_orig: { url: 'https://i.pinimg.com/originals/aa/bb/cc.jpg' },
      videos: null,
      storyPinData: {
        pages: [{
          blocks: [{
            __typename: 'StoryPinVideoBlock',
            videoDataV2: {
              videoList: {
                vHLSV3MOBILE: {
                  url: 'https://v1.pinimg.com/videos/iht/hls/aa/bb/cc.m3u8',
                  width: 576, height: 1024, duration: 5000
                }
              }
            }
          }]
        }]
      }
    }));
    expect(pin.videoUrl).toContain('.m3u8');
    expect(pin.videoIsHls).toBe(true);
  });

  test('pin de imagem: confirmado sem vídeo (tipo incompatível é certeza)', () => {
    const pin = parsePinterestPin(currentPage({
      entityId: '113',
      seoTitle: 'Foto',
      images_orig: { url: 'https://i.pinimg.com/originals/aa/bb/cc.jpg' },
      videos: null,
      storyPinData: {
        pages: [{
          blocks: [{
            __typename: 'StoryPinImageBlock',
            images_750x: { url: 'https://i.pinimg.com/736x/aa/bb/cc.jpg' },
            images_orig: null
          }]
        }]
      }
    }));
    expect(pin.confirmed).toBe(true);
    expect(pin.videoUrl).toBeUndefined();
    expect(pin.gifUrl).toBeUndefined();
    expect(pin.imageUrl).toBe('https://i.pinimg.com/originals/aa/bb/cc.jpg');
  });

  test('pin em páginas com várias imagens: álbum na ordem', () => {
    const page = (hash: string) => ({
      blocks: [{
        __typename: 'StoryPinImageBlock',
        images_750x: { url: `https://i.pinimg.com/736x/aa/bb/${hash}.jpg` },
        images_orig: null
      }]
    });
    const pin = parsePinterestPin(currentPage({
      entityId: '114',
      images_orig: { url: 'https://i.pinimg.com/originals/aa/bb/01.jpg' },
      videos: null,
      storyPinData: { pages: [page('01'), page('02'), page('03')] }
    }));
    expect(pin.imageUrls).toEqual([
      'https://i.pinimg.com/originals/aa/bb/01.jpg',
      'https://i.pinimg.com/originals/aa/bb/02.jpg',
      'https://i.pinimg.com/originals/aa/bb/03.jpg'
    ]);
  });

  test('pin com gif original no formato atual', () => {
    const pin = parsePinterestPin(currentPage({
      entityId: '115',
      images_orig: { url: 'https://i.pinimg.com/originals/aa/bb/cc.gif' },
      videos: null,
      storyPinData: null
    }));
    expect(pin.gifUrl).toBe('https://i.pinimg.com/originals/aa/bb/cc.gif');
    expect(pin.confirmed).toBe(true);
  });

  test('resumo estruturado traz o MP4 do vídeo', () => {
    const extra = '<script data-test-id="video-snippet" type="application/ld+json">' +
      '{"@type":"VideoObject","duration":"PT6S","contentUrl":"https://v1.pinimg.com/videos/mc/720p/aa/bb/cc.mp4"}</script>';
    const pin = parsePinterestPin(currentPage({
      entityId: '116',
      images_orig: { url: 'https://i.pinimg.com/originals/aa/bb/cc.jpg' },
      videos: null,
      storyPinData: null
    }, extra));
    expect(pin.videoUrl).toBe('https://v1.pinimg.com/videos/mc/720p/aa/bb/cc.mp4');
    expect(pin.videoDuration).toBe(6);
  });
});

describe('TikTok imagens: tipo incompatível não vira erro genérico', () => {
  function stubFetch(alternativeData: Record<string, unknown>) {
    globalThis.fetch = (async (input: any) => {
      const url = String(input);
      if (url.includes('/api/?url=')) {
        return Response.json({ code: 0, data: alternativeData });
      }
      // Provedor principal indisponível neste cenário.
      return Response.json({ status: false, code: 'DOWN' }, { status: 502 });
    }) as typeof fetch;
  }

  test('publicação de vídeo pedida como imagens é 422 direto', async () => {
    stubFetch({ play: 'https://cdn.example/video.mp4', images: [] });
    try {
      await devWorldBRService.tiktokImages('https://vm.tiktok.com/Exemplo123/');
      throw new Error('deveria ter lançado');
    } catch (error: any) {
      expect(error.statusCode).toBe(422);
      expect(error.message).toContain('é um vídeo');
      expect(error.message).toContain('endpoint de vídeo');
    }
  });

  test('publicação de fotos devolve todas as imagens', async () => {
    stubFetch({
      play: 'https://cdn.example/slideshow.mp4',
      title: 'fotos',
      author: { nickname: 'autora' },
      images: ['https://cdn.example/1.jpg', 'https://cdn.example/2.jpg', 'https://cdn.example/3.jpg']
    });
    const result: any = await devWorldBRService.tiktokImages('https://www.tiktok.com/@autora/photo/123456789');
    expect(result.imagens).toEqual([
      'https://cdn.example/1.jpg',
      'https://cdn.example/2.jpg',
      'https://cdn.example/3.jpg'
    ]);
  });
});

describe('Mensagens de erro honestas', () => {
  test('falha 502 com mensagem para o usuário não é mascarada', async () => {
    const res = handleRouteError(
      new WarningError('Não foi possível obter este vídeo agora. Tente novamente mais tarde.', 502),
      '/api/download/play_video'
    );
    expect(res.status).toBe(502);
    const body = await res.json() as { message: string };
    expect(body.message).toBe('Não foi possível obter este vídeo agora. Tente novamente mais tarde.');
  });

  test('tempo limite 504 diz que excedeu o tempo limite', async () => {
    const res = handleRouteError(
      new DangerError('O download do áudio excedeu o tempo limite.', 504),
      '/api/download/play_audio'
    );
    const body = await res.json() as { message: string };
    expect(body.message).toContain('tempo limite');
  });

  test('detalhe interno continua mascarado', async () => {
    const res = handleRouteError(
      new DangerError('O provedor externo não aceitou a autenticação configurada.', 502),
      '/api/download/tiktok_images'
    );
    const body = await res.json() as { message: string };
    expect(body.message).not.toContain('provedor');
    expect(body.message).toContain('erro temporário');
  });
});

describe('Play: parâmetro ausente é erro direto, não 500', () => {
  test('play_audio sem nome', async () => {
    const req = new Request('http://localhost:3000/api/download/play_audio', {
      headers: { 'x-apikey': apiKey }
    });
    try {
      await downloadPlayAudioRoute(req, new URL(req.url));
      throw new Error('deveria ter lançado');
    } catch (error: any) {
      expect(error.statusCode).toBe(422);
      expect(error.message).toContain("'name'");
    }
  });

  test('play_video sem nome', async () => {
    const req = new Request('http://localhost:3000/api/download/play_video?query=', {
      headers: { 'x-apikey': apiKey }
    });
    try {
      await downloadPlayVideoRoute(req, new URL(req.url));
      throw new Error('deveria ter lançado');
    } catch (error: any) {
      expect(error.statusCode).toBe(422);
      expect(error.message).toContain("'name'");
    }
  });
});

describe('Causa real da extração para o registro interno', () => {
  test('extrai a linha de erro sem URL assinada', () => {
    const reason = extractorFailureReason(
      '[download] 10% of 4MiB\nERROR: [youtube] abc: Sign in to confirm you are not a bot. https://rr1.example/videoplayback?expire=1&sig=segredo'
    );
    expect(reason).toContain('Sign in to confirm');
    expect(reason).not.toContain('segredo');
    expect(reason).not.toContain('https://');
  });
});
