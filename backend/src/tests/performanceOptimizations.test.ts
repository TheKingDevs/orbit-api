import { afterEach, describe, expect, test } from 'bun:test';
import { CanvasService } from '@services/canvas.service';
import { DownloaderService, clearResolvedDownloadCache } from '@services/downloader.service';
import { clearTikTokImagesCache, devWorldBRService } from '@services/devworldbr.service';
import { askTextAi, resetTextAiStateForTests } from '@services/textAi.service';
import { AUDIO_SELECTOR, extractorFailureKind, isPreviewFormatId, pickFormat, ytDlpService } from '@services/ytdlp.service';
import { spotifyService, clearSpotifyDownloadCache } from '@services/spotify.service';
import { youtubeService } from '@services/youtube.service';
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
const originalYoutubeSearch = youtubeService.search;
const originalDownloadVideoWithAudio = ytDlpService.downloadVideoWithAudio;
const originalDownloadAudioMp3 = ytDlpService.downloadAudioMp3;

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
  youtubeService.search = originalYoutubeSearch;
  ytDlpService.downloadVideoWithAudio = originalDownloadVideoWithAudio;
  ytDlpService.downloadAudioMp3 = originalDownloadAudioMp3;
  clearResolvedDownloadCache();
  clearSpotifyDownloadCache();
  clearTikTokImagesCache();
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

  test('YouTube baixa e monta o vídeo com som (referência entregava mudo/truncado)', async () => {
    globalThis.fetch = asFetch(async () => Response.json({ title: 'Vídeo de teste', author_name: 'Canal', thumbnail_url: 'https://i.ytimg.com/vi/test/hqdefault.jpg' }));
    let muxed = 0;
    ytDlpService.downloadVideoWithAudio = async () => {
      muxed += 1;
      return '/tmp/youtube-test.mp4';
    };
    storageService.registerLocalFile = async (_path, mediaType, extension) => ({
      filename: `${'b'.repeat(32)}.${extension}`,
      path: '/tmp/youtube-test.mp4',
      extension,
      mediaType
    });

    const result = await new DownloaderService().processDownload({
      url: 'https://www.youtube.com/watch?v=test',
      platform: 'youtube',
      type: 'video'
    }, { baseUrl: 'http://localhost:3000' });

    expect(muxed).toBe(1);
    expect(result.success).toBe(true);
    expect(result.downloadUrl).toContain('/storage/');
    expect(result.metadata?.title).toBe('Vídeo de teste');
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

  test('fontes sem chave no limite caem rápido para a reserva da IA de texto', async () => {
    const previousReserve = process.env.OPENROUTER_APIKEY;
    resetTextAiStateForTests();
    process.env.OPENROUTER_APIKEY = 'chave-teste-reserva';
    globalThis.fetch = asFetch(async (_url, init) => {
      const model = JSON.parse(String((init as RequestInit)?.body)).model;
      if (model === 'openrouter/free') {
        return Response.json({ choices: [{ message: { content: 'resposta da reserva' } }] });
      }
      return new Response('rate limited', { status: 429 });
    });

    try {
      const start = performance.now();
      const result = await askTextAi('consulta sintética de teste');
      expect(result).toBe('resposta da reserva');
      expect(performance.now() - start).toBeLessThan(900);
    } finally {
      if (previousReserve === undefined) delete process.env.OPENROUTER_APIKEY;
      else process.env.OPENROUTER_APIKEY = previousReserve;
      resetTextAiStateForTests();
    }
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

  test('prévia curta nunca é escolhida como faixa completa', () => {
    // Seletor de download exclui o formato de prévia em toda reserva.
    expect(AUDIO_SELECTOR).toContain('[format_id!*=_preview]');
    expect(isPreviewFormatId('hls_mp3_1_0_preview')).toBe(true);
    expect(isPreviewFormatId('hls_aac_160k')).toBe(false);
    // Só prévia disponível: nenhuma escolha (quem chama recusa).
    const onlyPreview = {
      formats: [
        { format_id: 'hls_mp3_1_0_preview', ext: 'mp3', acodec: 'mp3', vcodec: 'none', abr: 128, url: 'https://x/preview', protocol: 'm3u8_native' },
        { format_id: 'http_mp3_1_0_preview', ext: 'mp3', acodec: 'mp3', vcodec: 'none', abr: 128, url: 'https://x/preview2', protocol: 'https' }
      ]
    };
    expect(pickFormat(onlyPreview, 'audio')).toBeUndefined();
    // Completa ao lado da prévia: a completa vence mesmo com a
    // prévia declarando o mesmo bitrate.
    const mixed = {
      formats: [
        { format_id: 'hls_aac_160k_preview', ext: 'm4a', acodec: 'mp4a.40.2', vcodec: 'none', abr: 160, url: 'https://x/previa', protocol: 'm3u8_native' },
        { format_id: 'hls_aac_96k', ext: 'm4a', acodec: 'mp4a.40.2', vcodec: 'none', abr: 96, url: 'https://x/completa', protocol: 'm3u8_native' }
      ]
    };
    expect(pickFormat(mixed, 'audio')?.url).toBe('https://x/completa');
  });

  test('faixa protegida é falha definitiva e formato indisponível não repete', () => {
    expect(extractorFailureKind('ERROR: [soundcloud] 1: This video is DRM protected')).toBe('definitive');
    expect(extractorFailureKind('ERROR: [soundcloud] 1: Requested format is not available.')).toBe('extraction');
  });

  test('áudio do YouTube entrega o arquivo baixado (referência chegava truncada)', async () => {
    globalThis.fetch = asFetch(async () => Response.json({ title: 'Áudio de teste', author_name: 'Canal' }));
    ytDlpService.downloadAudioMp3 = async () => '/tmp/youtube-audio.mp3';
    storageService.registerLocalFile = async (_path, mediaType, extension) => ({
      filename: `${'c'.repeat(32)}.${extension}`,
      path: '/tmp/youtube-audio.m4a',
      extension,
      mediaType
    });

    const result = await new DownloaderService().processDownload({
      url: 'https://www.youtube.com/watch?v=audioref1',
      platform: 'youtube',
      type: 'audio'
    }, { baseUrl: 'http://localhost:3000' });

    expect(result.success).toBe(true);
    expect(result.mediaType).toBe('audio');
    expect(result.downloadUrl).toMatch(new RegExp(`^http://localhost:3000/storage/${'c'.repeat(32)}\\.mp3\\?exp=\\d+&sig=[a-f0-9]{64}$`));
  });

  test('áudio do YouTube por link direto usa o caminho rápido do play', async () => {
    ytDlpService.resolve = async () => ({
      mediaType: 'audio',
      directUrl: 'https://rr1---sn-abc123.googlevideo.com/videoplayback?expire=1',
      suggestedExt: 'mp4',
      metadata: { title: 'Áudio de teste', duration: 213, author: 'Canal' },
      audioOnly: false,
      protocol: 'https'
    });
    ytDlpService.downloadAudioMp3 = async () => '/tmp/youtube-test.mp3';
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
    expect(result.downloadUrl).toMatch(new RegExp(`^http://localhost:3000/storage/${'d'.repeat(32)}\\.mp3\\?exp=\\d+&sig=[a-f0-9]{64}$`));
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
    expect(result.downloadUrl).toMatch(new RegExp(`^http://localhost:3000/storage/${'e'.repeat(32)}\\.m4a\\?exp=\\d+&sig=[a-f0-9]{64}$`));
  });

  test('repetir o mesmo download devolve o arquivo em cache sem baixar de novo', async () => {
    globalThis.fetch = asFetch(async () => Response.json({ title: 'Áudio em cache', author_name: 'Canal' }));
    let downloads = 0;
    ytDlpService.downloadAudioMp3 = async () => {
      downloads += 1;
      return '/tmp/youtube-cache.mp3';
    };
    storageService.registerLocalFile = async (_path, mediaType, extension) => ({
      filename: `${'f'.repeat(32)}.${extension}`,
      path: '/tmp/youtube-cache.m4a',
      extension,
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
    expect(downloads).toBe(1);
  });

  test('Spotify escolhe o áudio oficial e entrega o arquivo íntegro', async () => {
    spotifyService.fetchTrackMetadata = async () => ({
      title: 'Never Gonna Give You Up',
      artist: 'Rick Astley',
      duration: 214,
      thumbnail: 'https://example.test/thumb.jpg'
    });
    // O clipe (mais longo) vem primeiro na busca; o áudio oficial, com a
    // duração da faixa, é o candidato escolhido.
    youtubeService.search = async () => ({
      status: 200,
      query: 'teste',
      total: 2,
      resultados: [],
      data: [
        { id: 'clipe', titulo: 'Rick Astley - Never Gonna Give You Up (Official Video)', segundos: 214, canal: 'Rick Astley' },
        { id: 'audio', titulo: 'Rick Astley - Never Gonna Give You Up (Official Audio)', segundos: 213, canal: 'Rick Astley' }
      ],
      results: []
    }) as any;
    let downloadedFrom = '';
    ytDlpService.downloadAudioBest = async (url: string) => {
      downloadedFrom = url;
      return { path: '/tmp/spotify-test.m4a', extension: 'm4a' as const };
    };
    storageService.registerLocalFile = async (_path, mediaType, extension) => ({
      filename: `${'a'.repeat(31)}1.${extension}`,
      path: '/tmp/spotify-test.m4a',
      extension,
      mediaType
    });

    const result = await spotifyService.downloadTrack('https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC');
    expect(downloadedFrom).toContain('watch?v=audio');
    expect(result.stored.filename).toContain('.m4a');
    expect(result.metadata.title).toBe('Never Gonna Give You Up');
    expect(result.metadata.author).toBe('Rick Astley');

    // Repetição usa o cache: a busca não roda de novo.
    youtubeService.search = async () => {
      throw new Error('O cache deve evitar nova busca.');
    };
    const cached = await spotifyService.downloadTrack('https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC');
    expect(cached.stored.filename).toBe(result.stored.filename);
  });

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
      'https://www.tiktok.com/@orbit/photo/123456789'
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
