import { afterEach, describe, expect, test } from 'bun:test';
import { canonicalMediaUrl, shareInflight } from '@utils/ttlCache.util';
import { DownloaderService, clearResolvedDownloadCache, downloadCacheKey } from '@services/downloader.service';
import { storageService } from '@services/storage.service';

const originalFetch = globalThis.fetch;
const originalRegisterRemote = storageService.registerRemote;

afterEach(() => {
  globalThis.fetch = originalFetch;
  storageService.registerRemote = originalRegisterRemote;
  clearResolvedDownloadCache();
});

describe('identidade canônica para cache de mídia', () => {
  test('variações do mesmo vídeo compartilham a entrada', () => {
    const watch = canonicalMediaUrl('https://www.youtube.com/watch?v=kJQP7kiw5Fk&si=abc&utm_source=x');
    expect(canonicalMediaUrl('https://youtu.be/kJQP7kiw5Fk?t=42')).toBe(watch);
    expect(canonicalMediaUrl('https://www.youtube.com/shorts/kJQP7kiw5Fk')).toBe(watch);
    expect(canonicalMediaUrl('https://music.youtube.com/watch?v=kJQP7kiw5Fk')).toBe(watch);
  });

  test('publicações: código/id manda, rastreamento não', () => {
    expect(canonicalMediaUrl('https://www.instagram.com/reel/ABC12345/?igsh=xyz'))
      .toBe(canonicalMediaUrl('https://www.instagram.com/p/ABC12345/'));
    expect(canonicalMediaUrl('https://www.tiktok.com/@autor/video/123456789?is_from_webapp=1'))
      .toBe('tiktok:123456789');
    expect(canonicalMediaUrl('https://br.pinterest.com/pin/618752436344162537/sent/?invite_code=x'))
      .toBe('pinterest:618752436344162537');
    expect(canonicalMediaUrl('https://x.com/autor/status/123456789?s=20'))
      .toBe(canonicalMediaUrl('https://twitter.com/outro/status/123456789'));
    expect(canonicalMediaUrl('https://www.threads.net/@autor/post/ABC12345?xmt=zzz'))
      .toBe('threads:ABC12345');
    expect(canonicalMediaUrl('https://open.spotify.com/intl-pt/track/4uLU6hMCjMI75M1A2tKUQC?si=x'))
      .toBe('spotify:4uLU6hMCjMI75M1A2tKUQC');
  });

  test('conteúdos diferentes não colidem', () => {
    expect(canonicalMediaUrl('https://youtu.be/kJQP7kiw5Fk'))
      .not.toBe(canonicalMediaUrl('https://youtu.be/dQw4w9WgXcQ'));
    expect(downloadCacheKey({ url: 'https://youtu.be/kJQP7kiw5Fk', platform: 'youtube', type: 'audio' }))
      .not.toBe(downloadCacheKey({ url: 'https://youtu.be/kJQP7kiw5Fk', platform: 'youtube', type: 'video' }));
  });
});

describe('pedidos simultâneos iguais', () => {
  test('shareInflight executa uma vez e compartilha o resultado', async () => {
    const inflight = new Map<string, Promise<number>>();
    let calls = 0;
    const task = async () => {
      calls += 1;
      await new Promise(resolve => setTimeout(resolve, 20));
      return 42;
    };
    const results = await Promise.all([
      shareInflight(inflight, 'k', task),
      shareInflight(inflight, 'k', task),
      shareInflight(inflight, 'k', task)
    ]);
    expect(results).toEqual([42, 42, 42]);
    expect(calls).toBe(1);
    expect(inflight.size).toBe(0);
  });

  test('shareInflight não guarda falha: próxima chamada tenta de novo', async () => {
    const inflight = new Map<string, Promise<number>>();
    let calls = 0;
    const task = async () => {
      calls += 1;
      if (calls === 1) throw new Error('falha');
      return 7;
    };
    await expect(shareInflight(inflight, 'k', task)).rejects.toThrow('falha');
    await expect(shareInflight(inflight, 'k', task)).resolves.toBe(7);
    expect(calls).toBe(2);
  });

  test('download repetido em paralelo resolve uma vez só na origem', async () => {
    let fetches = 0;
    globalThis.fetch = (async () => {
      fetches += 1;
      await new Promise(resolve => setTimeout(resolve, 30));
      return Response.json({
        code: 0,
        data: { hdplay: 'https://cdn.example/video.mp4', title: 'Vídeo', duration: 11 }
      });
    }) as typeof fetch;
    storageService.registerRemote = async (_url, mediaType, extension) => ({
      filename: `${'a'.repeat(32)}.${extension || 'mp4'}`,
      path: '/tmp/video.mp4',
      extension: extension || 'mp4',
      mediaType
    });

    const service = new DownloaderService();
    const dto = { url: 'https://vm.tiktok.com/ZSpk6mMKE/', platform: 'tiktok' as const, type: 'video' as const };
    const [first, second] = await Promise.all([
      service.processDownload(dto, { baseUrl: 'http://localhost:3000' }),
      service.processDownload(dto, { baseUrl: 'http://localhost:3000' })
    ]);
    expect(first.success).toBe(true);
    expect(second.downloadUrl).toBe(first.downloadUrl);
    expect(fetches).toBe(1);

    // Repetição depois de pronto também não toca na origem (cache).
    await service.processDownload(dto, { baseUrl: 'http://localhost:3000' });
    expect(fetches).toBe(1);
  });
});

import { btchDownloaderService, clearBtchDownloadCache } from '@services/btchDownloader.service';
import { capCutService, clearCapCutCache } from '@services/capcut.service';

describe('cache de Threads/X/Drive e CapCut', () => {
  test('X/Twitter repetido não consulta a origem de novo', async () => {
    clearBtchDownloadCache();
    let fetches = 0;
    globalThis.fetch = (async () => {
      fetches += 1;
      return Response.json({
        tweet: {
          text: 'foto',
          author: { screen_name: 'autor', name: 'Autor' },
          media: { all: [{ type: 'photo', url: 'https://pbs.twimg.com/media/foto.jpg' }] }
        }
      });
    }) as typeof fetch;

    const url = 'https://x.com/autor/status/123456789?s=20';
    const first = await btchDownloaderService.download('twitter', url, 'auto', 'http://localhost:3000');
    const second = await btchDownloaderService.download('twitter', 'https://twitter.com/autor/status/123456789', 'auto', 'http://localhost:3000');
    expect(first.success).toBe(true);
    expect(second.downloadUrl).toBe(first.downloadUrl);
    expect(fetches).toBe(1);
    clearBtchDownloadCache();
  });

  test('template repetido não relê a página', async () => {
    clearCapCutCache();
    // Com proxy de egresso configurado, a busca segura usa o fetch
    // global (mockável); sem ele, o caminho fixa o DNS direto.
    const originalProxy = process.env.HTTPS_PROXY;
    process.env.HTTPS_PROXY = 'http://127.0.0.1:9';
    let fetches = 0;
    globalThis.fetch = (async () => {
      fetches += 1;
      return new Response(
        '<html><head><meta property="og:title" content="Template"></head>'
        + '<body>{"videoUrl":"https://v16.capcutcdn-us.com/video.mp4"}</body></html>',
        { headers: { 'Content-Type': 'text/html' } }
      );
    }) as typeof fetch;

    const url = 'https://www.capcut.com/template-detail/7558294474535750973';
    const first = await capCutService.resolveTemplate(url);
    const second = await capCutService.resolveTemplate(`${url}?utm_source=x`);
    expect(first.directUrl).toContain('video.mp4');
    expect(second.directUrl).toBe(first.directUrl);
    expect(fetches).toBe(1);
    clearCapCutCache();
    if (originalProxy === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = originalProxy;
  });
});

import { parsePinterestPin, parsePinterestPinInfo } from '@utils/pinterestPin.util';

describe('Pinterest: fonte leve de informações do pin', () => {
  test('pin animado em páginas: vídeo MP4, capa original e duração', () => {
    const pin = parsePinterestPinInfo({
      status: 'success',
      data: [{
        id: '618752436344162537',
        is_video: false,
        videos: null,
        description: 'Animação',
        pinner: { profile_url: 'https://www.pinterest.com/autora/' },
        images: { '564x': { url: 'https://i.pinimg.com/564x/aa/bb/cc.jpg', width: 564, height: 1002 } },
        story_pin_data: {
          metadata: { pin_title: '' },
          pages: [{
            image: { images: { originals: { url: 'https://i.pinimg.com/originals/aa/bb/cc.jpg', width: 576, height: 1024 } } },
            blocks: [{
              video_data: {
                video_list: {
                  V_720P: {
                    V_720P: { url: 'https://v1.pinimg.com/videos/mc/720p/aa.mp4', width: 576, height: 1024, duration: 6566 },
                    V_HLSV4: { url: 'https://v1.pinimg.com/videos/iht/hls/aa.m3u8', width: 576, height: 1024, duration: 6566 }
                  }
                }
              }
            }]
          }]
        }
      }]
    });
    expect(pin?.confirmed).toBe(true);
    expect(pin?.videoUrl).toBe('https://v1.pinimg.com/videos/mc/720p/aa.mp4');
    expect(pin?.videoIsHls).toBe(false);
    expect(pin?.videoDuration).toBe(7);
    expect(pin?.imageUrl).toBe('https://i.pinimg.com/originals/aa/bb/cc.jpg');
    expect(pin?.author).toBe('autora');
  });

  test('pin de imagem: original a partir do maior tamanho', () => {
    const pin = parsePinterestPinInfo({
      data: [{
        id: '123456789',
        images: {
          '236x': { url: 'https://i.pinimg.com/236x/aa/bb/cc.jpg', width: 236 },
          '736x': { url: 'https://i.pinimg.com/736x/aa/bb/cc.jpg', width: 736 }
        }
      }]
    });
    expect(pin?.imageUrl).toBe('https://i.pinimg.com/originals/aa/bb/cc.jpg');
    expect(pin?.videoUrl).toBeUndefined();
  });

  test('resposta sem pin ou fora da rede de mídia não vira mídia', () => {
    expect(parsePinterestPinInfo({ data: [] })).toBeUndefined();
    expect(parsePinterestPinInfo(null)).toBeUndefined();
    expect(parsePinterestPinInfo({
      data: [{ id: '1', images: { '736x': { url: 'https://example.com/foto.jpg', width: 736 } } }]
    })).toBeUndefined();
  });

  test('página bloqueada por login é marcada para falha rápida', () => {
    const pin = parsePinterestPin('<script>{"v3GetPinQueryv2":{"__typename":"AuthGateBlocked"}}</script>');
    expect(pin.authGated).toBe(true);
    expect(pin.confirmed).toBe(false);
  });
});

import { extractorFailureKind } from '@services/ytdlp.service';

describe('falha rápida do extrator', () => {
  test('erro definitivo não repete a extração', () => {
    expect(extractorFailureKind('ERROR: [Instagram] ABC: There is no video in this post')).toBe('definitive');
    expect(extractorFailureKind('ERROR: Unable to download webpage: HTTP Error 404: Not Found')).toBe('definitive');
    expect(extractorFailureKind('ERROR: Private video. Sign in if you have been granted access')).toBe('definitive');
  });

  test('recusa da origem é falha de extração, não de conversão', () => {
    expect(extractorFailureKind('ERROR: unable to download video data: HTTP Error 403: Forbidden')).toBe('extraction');
    expect(extractorFailureKind('ERROR: [youtube] ABC: Sign in to confirm you are not a bot')).toBe('extraction');
  });

  test('falha de montagem/conversão permite o caminho alternativo', () => {
    expect(extractorFailureKind('ERROR: Postprocessing: Conversion failed!')).toBe('conversion');
    expect(extractorFailureKind('')).toBe('unknown');
  });
});

import { capStreamBytes } from '@routes/public/storage';

describe('entrega por referência', () => {
  test('origem parada corta a entrega; fluxo lento mas vivo termina', async () => {
    const stalled = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]));
        // Nunca entrega o resto.
      }
    });
    const reader = capStreamBytes(stalled, 1024, 50).getReader();
    await reader.read();
    await expect(reader.read()).rejects.toThrow('parou de responder');

    const slow = new ReadableStream<Uint8Array>({
      async start(controller) {
        for (let index = 0; index < 3; index += 1) {
          await new Promise(resolve => setTimeout(resolve, 20));
          controller.enqueue(new Uint8Array([index]));
        }
        controller.close();
      }
    });
    const bytes = new Uint8Array(await new Response(capStreamBytes(slow, 1024, 500)).arrayBuffer());
    expect([...bytes]).toEqual([0, 1, 2]);
  });
});
