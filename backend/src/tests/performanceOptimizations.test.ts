import { afterEach, describe, expect, test } from 'bun:test';
import { CanvasService } from '@services/canvas.service';
import { DownloaderService, clearResolvedDownloadCache } from '@services/downloader.service';
import { devWorldBRService } from '@services/devworldbr.service';
import { pickFormat, ytDlpService } from '@services/ytdlp.service';
import { spotifyService, clearSpotifyDownloadCache } from '@services/spotify.service';
import { storageService } from '@services/storage.service';
import { db } from '@utils/db.util';
import { firstSuccessful } from '@utils/async.util';
import type { User } from '@models/User';

const originalFetch = globalThis.fetch;
const originalSaveFromUrl = storageService.saveFromUrl;
const originalRegisterRemote = storageService.registerRemote;
const originalRegisterLocalFile = storageService.registerLocalFile;
const originalYtSearch = devWorldBRService.ytSearch;
const originalYoutubeMediaSource = devWorldBRService.youtubeMediaSource;
const originalYtDlpResolve = ytDlpService.resolve;
const originalYtDlpSearchYouTube = ytDlpService.searchYouTube;
const originalYtDlpDownloadAudioBest = ytDlpService.downloadAudioBest;
const originalSpotifyFetchMetadata = spotifyService.fetchTrackMetadata;

function asFetch(handler: (url: string | URL, init?: RequestInit) => Promise<Response>): typeof fetch {
  return handler as unknown as typeof fetch;
}

function testUser(id: string): User {
  return {
    id,
    email: `${id}@example.test`,
    apiKey: `key-${id}`,
    token: `key-${id}`,
    plan: 'free',
    role: 'public',
    dailyRequests: 0,
    lastResetDate: new Date().toISOString().split('T')[0],
    monthlyRequests: 0,
    lastMonthlyResetMonth: new Date().toISOString().slice(0, 7),
    violationCount: 0
  };
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  storageService.saveFromUrl = originalSaveFromUrl;
  storageService.registerRemote = originalRegisterRemote;
  storageService.registerLocalFile = originalRegisterLocalFile;
  devWorldBRService.ytSearch = originalYtSearch;
  devWorldBRService.youtubeMediaSource = originalYoutubeMediaSource;
  ytDlpService.resolve = originalYtDlpResolve;
  ytDlpService.searchYouTube = originalYtDlpSearchYouTube;
  ytDlpService.downloadAudioBest = originalYtDlpDownloadAudioBest;
  spotifyService.fetchTrackMetadata = originalSpotifyFetchMetadata;
  clearResolvedDownloadCache();
  clearSpotifyDownloadCache();
});

describe('rotas rápidas sem provedores externos', () => {
  test('TikTok short link não espera três segundos antes de resolver', async () => {
    globalThis.fetch = asFetch(async () => Response.json({
      code: 0,
      data: { play: 'https://cdn.tiktok.com/video.mp4', title: 'Vídeo de teste' }
    }));
    let registeredProvider: string | undefined;
    storageService.registerRemote = async (_url, mediaType, extension, provider) => {
      registeredProvider = provider;
      return {
        filename: `${'a'.repeat(32)}.mp4`,
        path: '/tmp/tiktok-test.mp4',
        extension: extension || 'mp4',
        mediaType
      };
    };

    const start = performance.now();
    const result = await new DownloaderService().processDownload({
      url: 'https://vm.tiktok.com/ZSpk6mMKE/',
      platform: 'tiktok',
      type: 'video'
    }, { baseUrl: 'http://localhost:3000' });

    expect(performance.now() - start).toBeLessThan(1_000);
    expect(result.success).toBe(true);
    expect(result.mediaType).toBe('video');
    expect(registeredProvider).toBe('tikwm');
  });

  test('YouTube devolve referência de storage sem baixar o arquivo na requisição', async () => {
    globalThis.fetch = asFetch(async () => Response.json({ title: 'Vídeo de teste', author_name: 'Canal', thumbnail_url: 'https://i.ytimg.com/vi/test/hqdefault.jpg' }));
    // O vídeo do YouTube agora resolve pela extração local (a URL do
    // provedor antigo devolvia 401 sem chave): o teste fixa a extração
    // para manter o contrato rápido e preguiçoso (sem baixar o arquivo).
    ytDlpService.resolve = async () => ({
      directUrl: 'https://rr1---sn-abc123.googlevideo.com/videoplayback?expire=1&test=1',
      suggestedExt: 'mp4',
      metadata: { title: 'Vídeo de teste', duration: 0, author: 'Canal', thumbnail: 'https://i.ytimg.com/vi/test/hqdefault.jpg' }
    });
    storageService.saveFromUrl = async () => {
      throw new Error('A rota não deve baixar o arquivo durante a resolução.');
    };
    storageService.registerRemote = async (_url, mediaType, extension) => ({
      filename: `${'b'.repeat(32)}.${extension}`,
      path: '/tmp/youtube-test.mp4',
      extension: extension || 'mp4',
      mediaType
    });

    const start = performance.now();
    const result = await new DownloaderService().processDownload({
      url: 'https://www.youtube.com/watch?v=test',
      platform: 'youtube',
      type: 'video'
    }, { baseUrl: 'http://localhost:3000' });

    expect(performance.now() - start).toBeLessThan(1_000);
    expect(result.success).toBe(true);
    expect(result.downloadUrl).toContain('/storage/');
  });

  test('Canvas padrão usa avatar local sem buscar serviço externo', async () => {
    const internals = CanvasService as unknown as {
      loadRemoteImage: (url: string) => Promise<unknown>;
    };
    const originalLoadRemoteImage = internals.loadRemoteImage;
    let remoteLoads = 0;
    internals.loadRemoteImage = async () => {
      remoteLoads += 1;
      throw new Error('A rota padrão não deve depender de rede.');
    };

    try {
      const start = performance.now();
      const result = await CanvasService.generateWelcomeCard({
        username: 'Codex Test',
        avatarUrl: undefined,
        bgUrl: undefined
      });

      expect(result.length).toBeGreaterThan(0);
      expect(remoteLoads).toBe(0);
      expect(performance.now() - start).toBeLessThan(2_500);
    } finally {
      internals.loadRemoteImage = originalLoadRemoteImage;
    }
  });

  test('provedor lento devolve timeout e não registra o prompt', async () => {
    const previousTimeout = process.env.PROVIDER_TIMEOUT_MS;
    process.env.PROVIDER_TIMEOUT_MS = '250';
    // O cliente do provedor usa fetch global: simula resposta lenta (1s).
    globalThis.fetch = asFetch(async () => {
      await new Promise(resolve => setTimeout(resolve, 1_000));
      return Response.json({ response: 'ok' });
    });

    try {
      const start = performance.now();
      await expect(devWorldBRService.gpt('consulta sintética de teste'))
        .rejects.toMatchObject({ statusCode: 504 });
      expect(performance.now() - start).toBeLessThan(900);
    } finally {
      if (previousTimeout === undefined) delete process.env.PROVIDER_TIMEOUT_MS;
      else process.env.PROVIDER_TIMEOUT_MS = previousTimeout;
    }

    await new Promise(resolve => setTimeout(resolve, 250));
  }, 5_000);
});

describe('cache de uso e índice de usuários', () => {
  test('findById resolve pelo índice e some após exclusão', async () => {
    const user = testUser(`usr-find-${crypto.randomUUID()}`);
    await db.addUser(user);

    try {
      expect(db.findById(user.id)).toBe(user);

      user.name = 'Nome atualizado';
      await db.saveUser(user);

      expect(db.findById(user.id)).toBe(user);
    } finally {
      await db.deleteUserById(user.id);
    }

    expect(db.findById(user.id)).toBeUndefined();
  });

  test('leituras simultâneas compartilham o mesmo resultado e novas requisições invalidam o cache', async () => {
    const user = testUser(`usr-usage-${crypto.randomUUID()}`);
    await db.addUser(user);

    try {
      const now = Date.now();
      db.recordRequest(user.id, {
        method: 'GET',
        path: '/api/test/first',
        status: 200,
        timestamp: now - 1_000,
        durationMs: 4
      });

      const [first, second] = await Promise.all([
        db.getUsageStats(user.id, 7),
        db.getUsageStats(user.id, 7)
      ]);

      expect(first).toBe(second);
      expect(first.totalRequests).toBe(1);

      db.recordRequest(user.id, {
        method: 'POST',
        path: '/api/test/second',
        status: 201,
        timestamp: now,
        durationMs: 6
      });

      const third = await db.getUsageStats(user.id, 7);

      expect(third).not.toBe(first);
      expect(third.totalRequests).toBe(2);
      expect(third.recent[0].path).toBe('/api/test/second');
      expect(third.topEndpoints).toEqual(
        expect.arrayContaining([
          { path: '/api/test/first', count: 1 },
          { path: '/api/test/second', count: 1 }
        ])
      );
    } finally {
      await db.deleteUserById(user.id);
    }
  });
});

describe('áudio rápido: referência, extração sem reconversão e cache', () => {
  test('pickFormat prefere áudio só de áudio em m4a antes de opus com mais bitrate', () => {
    const data = {
      formats: [
        { format_id: '251', ext: 'webm', acodec: 'opus', vcodec: 'none', abr: 160, url: 'https://x/251', protocol: 'https' },
        { format_id: '140', ext: 'm4a', acodec: 'mp4a.40.2', vcodec: 'none', abr: 128, url: 'https://x/140', protocol: 'https' },
        { format_id: '18', ext: 'mp4', acodec: 'mp4a.40.2', vcodec: 'avc1.42001E', abr: null, url: 'https://x/18', protocol: 'https' }
      ]
    };
    const picked = pickFormat(data, 'audio');
    expect(picked?.url).toBe('https://x/140');
    expect(picked?.ext).toBe('m4a');
    expect(picked?.audioOnly).toBe(true);
    expect(picked?.protocol).toBe('https');
  });

  test('pickFormat marca formato combinado (vídeo+áudio) como não só de áudio', () => {
    const data = {
      formats: [
        { format_id: '18', ext: 'mp4', acodec: 'mp4a.40.2', vcodec: 'avc1.42001E', abr: null, url: 'https://x/18', protocol: 'https' }
      ]
    };
    const picked = pickFormat(data, 'audio');
    expect(picked?.url).toBe('https://x/18');
    expect(picked?.audioOnly).toBe(false);
  });

  test('pickFormat preserva o protocolo HLS do SoundCloud', () => {
    const data = {
      formats: [
        { format_id: 'hls_aac_160k', ext: 'm4a', acodec: 'mp4a.40.2', vcodec: 'none', abr: 160, url: 'https://playback.test/aac_160k/playlist.m3u8', protocol: 'm3u8_native' }
      ]
    };
    const picked = pickFormat(data, 'audio');
    expect(picked?.audioOnly).toBe(true);
    expect(picked?.protocol).toBe('m3u8_native');
  });

  test('áudio do YouTube com formato só de áudio devolve a referência (download paralelo descartado)', async () => {
    ytDlpService.resolve = async () => ({
      mediaType: 'audio',
      directUrl: 'https://rr1---sn-abc123.googlevideo.com/videoplayback?expire=1&mime=audio%2Fmp4',
      suggestedExt: 'm4a',
      metadata: { title: 'Áudio de teste', duration: 213, author: 'Canal' },
      audioOnly: true,
      protocol: 'https'
    });
    // Resolução e download rodam em paralelo: a referência vence e o
    // arquivo baixado é descartado; o teste fixa o arquivo devolvido
    // pela referência, não pelo download.
    ytDlpService.downloadAudioBest = async () => ({ path: '/tmp/youtube-paralelo.m4a', extension: 'm4a' as const });
    storageService.registerRemote = async (_url, mediaType, extension) => ({
      filename: `${'c'.repeat(32)}.${extension}`,
      path: '/tmp/youtube-audio-test.m4a',
      extension: extension || 'm4a',
      mediaType
    });

    const start = performance.now();
    const result = await new DownloaderService().processDownload({
      url: 'https://www.youtube.com/watch?v=audioref1',
      platform: 'youtube',
      type: 'audio'
    }, { baseUrl: 'http://localhost:3000' });

    expect(performance.now() - start).toBeLessThan(1_000);
    expect(result.success).toBe(true);
    expect(result.mediaType).toBe('audio');
    expect(result.downloadUrl).toBe(`http://localhost:3000/storage/${'c'.repeat(32)}.m4a`);
  });

  test('áudio do YouTube com formato combinado baixa e extrai sem reconversão', async () => {
    ytDlpService.resolve = async () => ({
      mediaType: 'audio',
      directUrl: 'https://rr1---sn-abc123.googlevideo.com/videoplayback?expire=1',
      suggestedExt: 'mp4',
      metadata: { title: 'Áudio de teste', duration: 213, author: 'Canal' },
      audioOnly: false,
      protocol: 'https'
    });
    ytDlpService.downloadAudioBest = async () => ({ path: '/tmp/youtube-test.m4a', extension: 'm4a' as const });
    storageService.registerLocalFile = async (_path, mediaType, extension) => ({
      filename: `${'d'.repeat(32)}.${extension}`,
      path: '/tmp/youtube-test.m4a',
      extension,
      mediaType
    });

    const result = await new DownloaderService().processDownload({
      url: 'https://www.youtube.com/watch?v=audiocomb1',
      platform: 'youtube',
      type: 'audio'
    }, { baseUrl: 'http://localhost:3000' });

    expect(result.success).toBe(true);
    expect(result.mediaType).toBe('audio');
    expect(result.downloadUrl).toBe(`http://localhost:3000/storage/${'d'.repeat(32)}.m4a`);
  });

  test('SoundCloud HLS não usa referência: baixa o arquivo sem reconversão', async () => {
    ytDlpService.resolve = async () => ({
      mediaType: 'audio',
      directUrl: 'https://playback.test/aac_160k/playlist.m3u8',
      suggestedExt: 'm4a',
      metadata: { title: 'Faixa de teste', duration: 214, author: 'Artista' },
      audioOnly: true,
      protocol: 'm3u8_native'
    });
    let downloaded = 0;
    ytDlpService.downloadAudioBest = async () => {
      downloaded += 1;
      return { path: '/tmp/soundcloud-test.m4a', extension: 'm4a' as const };
    };
    storageService.registerLocalFile = async (_path, mediaType, extension) => ({
      filename: `${'e'.repeat(32)}.${extension}`,
      path: '/tmp/soundcloud-test.m4a',
      extension,
      mediaType
    });

    const result = await new DownloaderService().processDownload({
      url: 'https://soundcloud.com/teste/faixa',
      platform: 'soundcloud',
      type: 'audio'
    }, { baseUrl: 'http://localhost:3000' });

    expect(result.success).toBe(true);
    expect(result.mediaType).toBe('audio');
    expect(downloaded).toBe(1);
    expect(result.downloadUrl).toBe(`http://localhost:3000/storage/${'e'.repeat(32)}.m4a`);
  });

  test('repetir o mesmo download devolve o arquivo em cache sem resolver de novo', async () => {
    let resolves = 0;
    ytDlpService.resolve = async () => {
      resolves += 1;
      return {
        mediaType: 'audio',
        directUrl: 'https://rr1---sn-abc123.googlevideo.com/videoplayback?expire=1&mime=audio%2Fmp4',
        suggestedExt: 'm4a',
        metadata: { title: 'Áudio em cache', duration: 100, author: 'Canal' },
        audioOnly: true,
        protocol: 'https'
      };
    };
    storageService.registerRemote = async (_url, mediaType, extension) => ({
      filename: `${'f'.repeat(32)}.${extension}`,
      path: '/tmp/youtube-cache-test.m4a',
      extension: extension || 'm4a',
      mediaType
    });

    const dto = {
      url: 'https://www.youtube.com/watch?v=cacheaudio1',
      platform: 'youtube',
      type: 'audio'
    } as const;
    const first = await new DownloaderService().processDownload(dto, { baseUrl: 'http://localhost:3000' });
    const second = await new DownloaderService().processDownload(dto, { baseUrl: 'http://localhost:3000' });

    expect(first.downloadUrl).toBe(second.downloadUrl);
    expect(resolves).toBe(1);
  });

  test('Spotify usa o caminho rápido por referência sem o download completo', async () => {
    spotifyService.fetchTrackMetadata = async () => ({
      title: 'Never Gonna Give You Up',
      artist: 'Rick Astley',
      duration: 214,
      thumbnail: 'https://example.test/thumb.jpg'
    });
    ytDlpService.searchYouTube = async () => ({
      videoId: 'dQw4w9WgXcQ',
      title: 'Rick Astley - Never Gonna Give You Up',
      duration: 213
    });
    ytDlpService.resolve = async () => ({
      mediaType: 'audio',
      directUrl: 'https://rr1---sn-abc123.googlevideo.com/videoplayback?expire=1&mime=audio%2Fmp4',
      suggestedExt: 'm4a',
      metadata: { title: 'Rick Astley - Never Gonna Give You Up', duration: 213, author: 'Rick Astley' },
      audioOnly: true,
      protocol: 'https'
    });
    ytDlpService.downloadAudioBest = async () => ({ path: '/tmp/spotify-paralelo.m4a', extension: 'm4a' as const });
    storageService.registerRemote = async (_url, mediaType, extension) => ({
      filename: `${'a'.repeat(31)}1.${extension}`,
      path: '/tmp/spotify-fast-test.m4a',
      extension: extension || 'm4a',
      mediaType
    });

    const start = performance.now();
    const result = await spotifyService.downloadTrack('https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC');
    expect(performance.now() - start).toBeLessThan(5_000);
    expect(result.stored.filename).toContain('.m4a');
    expect(result.metadata.title).toBe('Never Gonna Give You Up');
    expect(result.metadata.author).toBe('Rick Astley');

    // Repetição usa o cache: a resolução não roda de novo.
    let resolves = 0;
    ytDlpService.resolve = async () => {
      resolves += 1;
      throw new Error('O cache deve evitar nova resolução.');
    };
    const cached = await spotifyService.downloadTrack('https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC');
    expect(cached.stored.filename).toBe(result.stored.filename);
    expect(resolves).toBe(0);
  });
});

describe('corrida de fontes redundantes', () => {
  test('firstSuccessful devolve a primeira resposta sem esperar a tarefa lenta', async () => {
    const start = performance.now();
    const result = await firstSuccessful([
      () => new Promise<string>((_, reject) => {
        setTimeout(() => reject(new Error('fonte lenta')), 400);
      }),
      () => new Promise<string>(resolve => {
        setTimeout(() => resolve('fonte rápida'), 20);
      })
    ]);

    expect(result).toBe('fonte rápida');
    expect(performance.now() - start).toBeLessThan(250);
  });

  test('firstSuccessful rejeita com o primeiro erro quando todas falham', async () => {
    await expect(firstSuccessful([
      () => Promise.reject(new Error('primeiro erro')),
      () => new Promise((_, reject) => {
        setTimeout(() => reject(new Error('segundo erro')), 20);
      })
    ])).rejects.toThrow('primeiro erro');
  });

  test('imagens do TikTok usam o fallback TikWM sem aguardar o provedor lento', async () => {
    // O cliente do provedor e o fallback usam fetch global: o mock distingue
    // pela URL — provedor lento (800ms), fonte alternativa imediata.
    globalThis.fetch = asFetch(async (url) => {
      const href = String(url);
      if (href.includes('tikwm.com')) {
        return Response.json({
          code: 0,
          data: {
            title: 'Fotos de teste',
            author: { nickname: 'Autora' },
            images: ['https://cdn.tiktok.test/1.jpg', 'https://cdn.tiktok.test/2.jpg']
          }
        });
      }
      await new Promise(resolve => setTimeout(resolve, 800));
      return Response.json({ resultado: { 1: 'https://cdn.devworldbr.test/1.jpg' } });
    });

    const start = performance.now();
    const result = await devWorldBRService.tiktokImages(
      'https://www.tiktok.com/@orbit/video/123456789'
    );

    expect(performance.now() - start).toBeLessThan(500);
    expect(result.imagens).toEqual([
      'https://cdn.tiktok.test/1.jpg',
      'https://cdn.tiktok.test/2.jpg'
    ]);
    expect(result.titulo).toBe('Fotos de teste');
    expect(result.autor).toBe('Autora');
  });

  test('Pinterest usa o scraper quando ele resolve a mídia', async () => {
    const service = new DownloaderService() as unknown as {
      resolvePinterestMedia: (url: string, type: string) => Promise<unknown>;
      resolvePinterestWithFallback: (url: string, type: string) => Promise<{ directUrl: string }>;
    };

    service.resolvePinterestMedia = async () => ({
      mediaType: 'image',
      directUrl: 'https://i.pinimg.com/736x/aa/bb/cc.jpg',
      metadata: { title: 'Pinterest Media', duration: 0, author: 'Pinterest' }
    });

    const result = await service.resolvePinterestWithFallback(
      'https://www.pinterest.com/pin/123456789/',
      'image'
    );

    expect(result.directUrl).toBe('https://i.pinimg.com/736x/aa/bb/cc.jpg');
  });

  test('Pinterest cai para o extrator local quando o scraper não resolve', async () => {
    const service = new DownloaderService() as unknown as {
      resolvePinterestMedia: (url: string, type: string) => Promise<unknown>;
      resolvePinterestWithFallback: (url: string, type: string) => Promise<{ directUrl: string }>;
    };

    service.resolvePinterestMedia = async () => undefined;
    const originalGalleryDlUrls = ytDlpService.galleryDlUrls;
    ytDlpService.galleryDlUrls = async () => [
      'https://i.pinimg.com/originals/36/f7/76/test.jpg'
    ];

    try {
      const result = await service.resolvePinterestWithFallback(
        'https://www.pinterest.com/pin/123456789/',
        'image'
      );
      expect(result.directUrl).toContain('pinimg.com');
    } finally {
      ytDlpService.galleryDlUrls = originalGalleryDlUrls;
    }
  });
});
