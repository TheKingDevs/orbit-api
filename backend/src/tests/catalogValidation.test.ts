import { describe, expect, test } from 'bun:test';
import { readRequestParam } from '@utils/request.util';
import { extractPinterestPinId, parsePinterestWidgetPin } from '@utils/pinterestPin.util';

describe('Parâmetros no corpo da requisição', () => {
  test('dois parâmetros consultados em sequência leem o mesmo corpo', async () => {
    const req = new Request('http://localhost/api/download/spotify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Shape of You' })
    });
    const url = new URL(req.url);
    // A primeira consulta não acha a url; a segunda precisa achar o
    // nome no mesmo corpo, sem reler um corpo já consumido.
    expect(await readRequestParam(req, url, ['url', 'link'])).toBeUndefined();
    expect(await readRequestParam(req, url, ['name', 'query'])).toBe('Shape of You');
  });

  test('url e type no corpo são ambos enxergados', async () => {
    const req = new Request('http://localhost/api/download/facebook', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://www.facebook.com/x/videos/1/', type: 'image' })
    });
    const url = new URL(req.url);
    expect(await readRequestParam(req, url, ['url'])).toContain('facebook.com');
    expect(await readRequestParam(req, url, ['type'])).toBe('image');
  });

  test('formulário também é reutilizado entre consultas', async () => {
    const form = new FormData();
    form.set('name', 'musica teste');
    const req = new Request('http://localhost/api/download/spotify', { method: 'POST', body: form });
    const url = new URL(req.url);
    expect(await readRequestParam(req, url, ['url'])).toBeUndefined();
    expect(await readRequestParam(req, url, ['name'])).toBe('musica teste');
  });
});

describe('Pin público pela leitura de incorporação', () => {
  test('extrai o código do pin da URL completa', () => {
    expect(extractPinterestPinId('https://www.pinterest.com/pin/618752436344162537/sent/?x=1'))
      .toBe('618752436344162537');
    expect(extractPinterestPinId('https://pin.it/abc123')).toBeUndefined();
  });

  test('pin em páginas com vídeo devolve vídeo HLS e capa', () => {
    const pin = parsePinterestWidgetPin({
      data: [{
        images: { '564x': { url: 'https://i.pinimg.com/564x/aa/bb/cc.jpg', width: 564, height: 1002 } },
        story_pin_data: {
          pages: [{
            image: { images: { originals: { url: 'https://i.pinimg.com/originals/dd/ee/ff.jpg' } } },
            video: {
              video_list: {
                V_HLSV3_MOBILE: {
                  url: 'https://v1.pinimg.com/videos/iht/hls/aa/bb/cc.m3u8',
                  width: 576, height: 1024, duration: 6566
                }
              }
            }
          }],
          metadata: { pin_title: 'Titulo do pin' }
        },
        pinner: { full_name: 'Autora' }
      }]
    });
    expect(pin.confirmed).toBe(true);
    expect(pin.videoUrl).toContain('.m3u8');
    expect(pin.videoIsHls).toBe(true);
    expect(pin.videoDuration).toBe(7);
    expect(pin.imageUrl).toContain('/originals/');
    expect(pin.title).toBe('Titulo do pin');
    expect(pin.author).toBe('Autora');
  });

  test('pin só de imagem não inventa vídeo', () => {
    const pin = parsePinterestWidgetPin({
      data: [{
        images: { '736x': { url: 'https://i.pinimg.com/736x/aa/bb/cc.jpg', width: 736, height: 736 } }
      }]
    });
    expect(pin.confirmed).toBe(true);
    expect(pin.videoUrl).toBeUndefined();
    expect(pin.imageUrl).toBe('https://i.pinimg.com/originals/aa/bb/cc.jpg');
  });

  test('resposta vazia não confirma nada', () => {
    expect(parsePinterestWidgetPin({ data: [] }).confirmed).toBe(false);
    expect(parsePinterestWidgetPin(null).confirmed).toBe(false);
  });
});

import { pickTwitterVideoVariant } from '@services/btchDownloader.service';

describe('Variante de vídeo do X', () => {
  test('prefere 1080p à variante 4K pesada', () => {
    const url = pickTwitterVideoVariant({
      formats: [
        { url: 'https://video.twimg.com/vid/avc1/1280x720/a.mp4', bitrate: 2176000 },
        { url: 'https://video.twimg.com/vid/avc1/1920x1080/b.mp4', bitrate: 10368000 },
        { url: 'https://video.twimg.com/vid/avc1/3840x2160/c.mp4', bitrate: 25128000 }
      ]
    });
    expect(url).toContain('1920x1080');
  });
});
