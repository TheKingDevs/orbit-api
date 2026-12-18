import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { DownloaderService, clearResolvedDownloadCache } from '@services/downloader.service';
import { devWorldBRService } from '@services/devworldbr.service';
import { clearYoutubeSearchCache } from '@services/youtube.service';
import { storageService } from '@services/storage.service';
import { ytDlpService } from '@services/ytdlp.service';
import { hedgedFirstSuccessful } from '@utils/async.util';
import { youtubeMirrorCircuit, youtubeOriginCircuit } from '@utils/originCircuit.util';

const originalFetch = globalThis.fetch;
const originalRegisterLocalFile = storageService.registerLocalFile;
const originalDownloadAudioMp3 = ytDlpService.downloadAudioMp3;

function videoRenderer(id: string, title: string) {
  return {
    videoRenderer: {
      videoId: id,
      title: { runs: [{ text: title }] },
      lengthText: { simpleText: '3:21' },
      viewCountText: { simpleText: '1 mil visualizações' },
      publishedTimeText: { simpleText: 'há 1 ano' },
      ownerText: { runs: [{ text: 'Canal Teste' }] },
      thumbnail: { thumbnails: [{ url: `https://i.ytimg.com/vi/${id}/hqdefault.jpg` }] }
    }
  };
}

interface FetchCounts { direct: number; alternative: number }

/**
 * Rede falsa da busca: conta a consulta direta e a fonte alternativa.
 * Com `directFails`, a direta (consulta leve e página) falha e só a
 * alternativa responde.
 */
function mockSearchFetch(directFails = false): FetchCounts {
  const counts: FetchCounts = { direct: 0, alternative: 0 };
  globalThis.fetch = (async (url: string | URL) => {
    const href = String(url);
    if (href.includes('/youtubei/v1/search')) {
      counts.direct += 1;
      if (directFails) return new Response('erro', { status: 500 });
      return Response.json({
        contents: {
          section: {
            contents: [
              videoRenderer('abc12345678', 'Música Teste'),
              videoRenderer('def98765432', 'Outra Música')
            ]
          }
        }
      });
    }
    if (href.includes('youtube.com/results')) {
      if (directFails) return new Response('erro', { status: 500 });
      return new Response('<html></html>', { headers: { 'content-type': 'text/html' } });
    }
    counts.alternative += 1;
    return Response.json({
      status: true,
      data: [{
        id: 'abc12345678',
        url: 'https://www.youtube.com/watch?v=abc12345678',
        titulo: 'Música Teste',
        title: 'Música Teste',
        duracao: '3:21',
        duration: '3:21',
        segundos: 201,
        seconds: 201,
        canal: 'Canal Teste',
        channel: 'Canal Teste',
        thumbnail: 'https://i.ytimg.com/vi/abc12345678/hqdefault.jpg'
      }]
    });
  }) as unknown as typeof fetch;
  return counts;
}

function mockAudioDelivery(): { downloadedFrom: () => string } {
  let downloadedFrom = '';
  ytDlpService.downloadAudioMp3 = async (url: string) => {
    downloadedFrom = url;
    return '/tmp/play-search-shared.mp3';
  };
  storageService.registerLocalFile = async (_path, mediaType, extension) => ({
    filename: `${'b'.repeat(31)}2.${extension}`,
    path: '/tmp/play-search-shared.mp3',
    extension,
    mediaType
  });
  return { downloadedFrom: () => downloadedFrom };
}

beforeEach(() => {
  clearYoutubeSearchCache();
  clearResolvedDownloadCache();
  youtubeOriginCircuit.resetForTests();
  youtubeMirrorCircuit.resetForTests();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  storageService.registerLocalFile = originalRegisterLocalFile;
  ytDlpService.downloadAudioMp3 = originalDownloadAudioMp3;
  clearYoutubeSearchCache();
  clearResolvedDownloadCache();
  youtubeOriginCircuit.resetForTests();
  youtubeMirrorCircuit.resetForTests();
});

describe('play e busca de vídeos na mesma função', () => {
  test('buscar antes aquece o play: uma consulta só, sem fonte alternativa', async () => {
    const counts = mockSearchFetch();
    const delivery = mockAudioDelivery();

    const search = await devWorldBRService.ytSearch('musica compartilhada um', 5);
    expect(search.total).toBe(2);

    const play = await new DownloaderService().processDownload(
      { name: 'musica compartilhada um', platform: 'youtube', type: 'audio' },
      { baseUrl: 'http://localhost:3000' }
    );

    expect(counts.direct).toBe(1);
    expect(counts.alternative).toBe(0);
    expect(delivery.downloadedFrom()).toContain('watch?v=abc12345678');
    // Resposta do play só com o necessário: arquivo e dados do vídeo.
    expect(Object.keys(play).sort()).toEqual(
      ['downloadUrl', 'mediaType', 'message', 'metadata', 'success', 'thumbnail'].sort()
    );
    expect(play.metadata?.title).toBe('Música Teste');
    expect(play.metadata?.duration).toBe(201);
    expect(play.metadata?.author).toBe('Canal Teste');
    expect(play.thumbnail).toContain('abc12345678');
  });

  test('play antes aquece a busca v1 e v2, em qualquer limite', async () => {
    const counts = mockSearchFetch();
    mockAudioDelivery();

    await new DownloaderService().processDownload(
      { name: 'musica compartilhada dois', platform: 'youtube', type: 'audio' },
      { baseUrl: 'http://localhost:3000' }
    );
    expect(counts.direct).toBe(1);

    const v1 = await devWorldBRService.ytSearch('musica compartilhada dois', 1);
    const v2 = await devWorldBRService.ytSearchV2('musica compartilhada dois', 20);
    expect(v1.total).toBe(1);
    expect(v2.total).toBe(2);
    expect((v2.data as Array<{ title?: string }>)[0].title).toBe('Música Teste');
    expect(counts.direct).toBe(1);
    expect(counts.alternative).toBe(0);
  });

  test('busca com limite menor não esconde itens do limite maior', async () => {
    const counts = mockSearchFetch();

    const small = await devWorldBRService.ytSearch('musica compartilhada tres', 1);
    const large = await devWorldBRService.ytSearch('musica compartilhada tres', 20);
    expect(small.total).toBe(1);
    expect(large.total).toBe(2);
    expect(counts.direct).toBe(1);
  });

  test('direta falhando, a alternativa responde e aquece o cache', async () => {
    const counts = mockSearchFetch(true);

    const first = await devWorldBRService.ytSearch('musica compartilhada quatro');
    expect(first.total).toBe(1);
    expect(counts.alternative).toBe(1);

    const directAfterFirst = counts.direct;
    // Limite que a lista guardada já cobre vem do cache aquecido
    // pela alternativa, sem nova consulta.
    const second = await devWorldBRService.ytSearchV2('musica compartilhada quatro', 1);
    expect(second.total).toBe(1);
    expect(counts.direct).toBe(directAfterFirst);
    expect(counts.alternative).toBe(1);

    // Limite maior que a lista guardada tenta completar pela fonte
    // direta em vez de ficar preso no tamanho da alternativa; ela
    // falhando, entrega a lista guardada sem chamar a alternativa
    // de novo.
    const third = await devWorldBRService.ytSearch('musica compartilhada quatro', 50);
    expect(third.total).toBe(1);
    expect(counts.direct).toBeGreaterThan(directAfterFirst);
    expect(counts.alternative).toBe(1);
  });
});

describe('hedgedFirstSuccessful', () => {
  test('principal rápida não dispara a alternativa', async () => {
    let secondaryStarted = false;
    const result = await hedgedFirstSuccessful(
      async () => 'principal',
      async () => { secondaryStarted = true; return 'alternativa'; },
      40
    );
    expect(result).toBe('principal');
    await new Promise(resolve => setTimeout(resolve, 90));
    expect(secondaryStarted).toBe(false);
  });

  test('principal lenta deixa a alternativa vencer pelo hedge', async () => {
    const start = performance.now();
    const result = await hedgedFirstSuccessful(
      () => new Promise<string>(resolve => setTimeout(() => resolve('principal'), 400)),
      async () => 'alternativa',
      40
    );
    expect(result).toBe('alternativa');
    expect(performance.now() - start).toBeLessThan(250);
  });

  test('falha rápida da principal dispara a alternativa sem esperar o hedge', async () => {
    const start = performance.now();
    const result = await hedgedFirstSuccessful(
      async () => { throw new Error('principal indisponível'); },
      async () => 'alternativa',
      5_000
    );
    expect(result).toBe('alternativa');
    expect(performance.now() - start).toBeLessThan(250);
  });

  test('resposta curta da alternativa não vence a principal completa', async () => {
    const result = await hedgedFirstSuccessful(
      () => new Promise<string>(resolve => setTimeout(() => resolve('principal completa'), 120)),
      async () => 'alternativa curta',
      20,
      value => value.includes('completa')
    );
    expect(result).toBe('principal completa');
  });

  test('as duas curtas entregam a da principal; curta com a outra falhando é entregue', async () => {
    const bothShort = await hedgedFirstSuccessful(
      async () => 'principal curta',
      async () => 'alternativa curta',
      5_000,
      () => false
    );
    expect(bothShort).toBe('principal curta');

    const fallback = await hedgedFirstSuccessful(
      async () => { throw new Error('principal indisponível'); },
      async () => 'alternativa curta',
      5_000,
      () => false
    );
    expect(fallback).toBe('alternativa curta');
  });

  test('as duas falhando rejeita com o erro da principal', async () => {
    await expect(hedgedFirstSuccessful(
      async () => { throw new Error('erro principal'); },
      async () => { throw new Error('erro alternativa'); },
      10
    )).rejects.toThrow('erro principal');
  });
});
