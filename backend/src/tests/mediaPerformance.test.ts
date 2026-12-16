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
