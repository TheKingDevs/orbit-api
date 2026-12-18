import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { WarningError } from '@errors/index';
import { handleRouteError } from '@middlewares/errorHandler';
import { DownloaderService, clearResolvedDownloadCache, youtubeDownloadBudgetMs, youtubeFailureMessage } from '@services/downloader.service';
import { clearSpotifyDownloadCache, spotifyOriginFailureMessage, spotifyService } from '@services/spotify.service';
import { cobaltService, ownInstanceAudioBitrate, ownInstanceVideoQuality } from '@services/cobalt.service';
import { invidiousService } from '@services/invidious.service';
import { youtubeService } from '@services/youtube.service';
import { ytDlpService } from '@services/ytdlp.service';
import { JobQueue, jobQueue } from '@services/jobQueue.service';
import {
  OriginCircuit,
  ownInstanceCircuit,
  youtubeMirrorCircuit,
  youtubeOriginCircuit
} from '@utils/originCircuit.util';
import { sanitizePublicErrorMessage } from '@utils/publicErrorMessage.util';

const originalFetch = globalThis.fetch;
const originalDownloadAudioMp3 = ytDlpService.downloadAudioMp3;
const originalDownloadAudioBest = ytDlpService.downloadAudioBest;
const originalGetStreams = invidiousService.getStreams;
const originalYoutubeSearch = youtubeService.search;
const originalCobaltResolve = cobaltService.resolve;
const originalCobaltUrl = process.env.COBALT_API_URL;

beforeEach(() => {
  clearResolvedDownloadCache();
  clearSpotifyDownloadCache();
  youtubeOriginCircuit.resetForTests();
  youtubeMirrorCircuit.resetForTests();
  ownInstanceCircuit.resetForTests();
  delete process.env.COBALT_API_URL;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  ytDlpService.downloadAudioMp3 = originalDownloadAudioMp3;
  ytDlpService.downloadAudioBest = originalDownloadAudioBest;
  invidiousService.getStreams = originalGetStreams;
  youtubeService.search = originalYoutubeSearch;
  cobaltService.resolve = originalCobaltResolve;
  if (originalCobaltUrl === undefined) delete process.env.COBALT_API_URL;
  else process.env.COBALT_API_URL = originalCobaltUrl;
  clearResolvedDownloadCache();
  clearSpotifyDownloadCache();
  youtubeOriginCircuit.resetForTests();
  youtubeMirrorCircuit.resetForTests();
  ownInstanceCircuit.resetForTests();
});

describe('play/ytdl/spotify: causa real sem genérico', () => {
  test('recusa da origem passa na resposta HTTP e no erro do trabalho', async () => {
    const message = spotifyOriginFailureMessage(true, 'refused');
    expect(message).toContain('recusando pedidos deste servidor');

    const res = handleRouteError(new WarningError(message, 502), '/api/download/spotify');
    const body = await res.json() as Record<string, unknown>;
    expect(body.message).toBe(message);

    const queue = new JobQueue();
    const created = queue.submit('download', 'dono-teste', async () => {
      throw new WarningError(message, 502);
    });
    let record = queue.get(created.id, 'dono-teste');
    for (let i = 0; i < 50 && record?.status !== 'failed'; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 10));
      record = queue.get(created.id, 'dono-teste');
    }
    expect(record?.status).toBe('failed');
    expect(record?.error?.message).toBe(message);
  });

  test('detalhe interno continua mascarado nos dois caminhos', () => {
    expect(sanitizePublicErrorMessage('falha no cobalt via yt-dlp')).toContain('erro temporário');
    expect(sanitizePublicErrorMessage('COBALT_API_URL ausente')).toContain('erro temporário');
    expect(sanitizePublicErrorMessage('A origem recusou pedidos deste servidor.'))
      .toBe('A origem recusou pedidos deste servidor.');
  });

  test('mensagem diferente por recurso, sem trabalho dentro do trabalho', () => {
    const playAudio = youtubeFailureMessage('play', 'audio', false, 'refused');
    const playVideo = youtubeFailureMessage('play', 'video', false, 'refused');
    const linkAudio = youtubeFailureMessage('link', 'audio', false, 'refused');
    const linkVideo = youtubeFailureMessage('link', 'video', false, 'refused');
    expect(new Set([playAudio, playVideo, linkAudio, linkVideo]).size).toBe(4);
    expect(playAudio).toContain('música encontrada');
    expect(linkVideo).toContain('vídeo deste link');
    // Recusa conhecida não sugere trabalho: a alternativa já foi
    // tentada e o trabalho repetiria o mesmo caminho.
    for (const message of [playAudio, playVideo, linkAudio, linkVideo]) {
      expect(message).not.toContain('/api/jobs');
    }
    // Prazo fora do trabalho sugere; dentro, nunca.
    expect(youtubeFailureMessage('play', 'audio', false, 'timeout')).toContain('POST /api/jobs');
    expect(youtubeFailureMessage('play', 'audio', true, 'timeout')).not.toContain('/api/jobs');
    expect(youtubeFailureMessage('link', 'video', true, 'refused')).not.toContain('/api/jobs');
    expect(spotifyOriginFailureMessage(false, 'refused')).not.toContain('/api/jobs');
    expect(spotifyOriginFailureMessage(false, 'timeout')).toContain('POST /api/jobs');
    expect(spotifyOriginFailureMessage(true, 'timeout')).not.toContain('/api/jobs');
  });

  test('prova do disjuntor vence se quem provava sumiu sem registrar', () => {
    const circuit = new OriginCircuit(2, 60_000, 120_000);
    const now = Date.now();
    circuit.recordFailure(now);
    circuit.recordFailure(now);
    expect(circuit.allow(now + 61_000)).toBe(true);
    expect(circuit.allow(now + 62_000)).toBe(false);
    // Prova presa além do teto: outra chamada pode provar.
    expect(circuit.allow(now + 61_000 + 121_000)).toBe(true);
    circuit.recordSuccess();
    expect(circuit.allow(now + 61_000 + 121_000)).toBe(true);
  });

  test('origem e alternativa recusando: erro de recusa do recurso, rápido', async () => {
    ytDlpService.downloadAudioMp3 = async () => {
      const error = new WarningError('Não foi possível baixar o áudio deste link.', 502) as
        WarningError & { failureKind?: string };
      error.failureKind = 'extraction';
      throw error;
    };
    invidiousService.getStreams = async () => {
      throw new WarningError('Não foi possível obter esta mídia agora.', 502);
    };
    const startedAt = Date.now();
    let caught: unknown;
    try {
      await new DownloaderService().processDownload(
        { url: 'https://www.youtube.com/watch?v=abcdefghijk', platform: 'youtube', type: 'audio' },
        { baseUrl: 'http://localhost' }
      );
    } catch (error) {
      caught = error;
    }
    expect(Date.now() - startedAt).toBeLessThan(5_000);
    expect(caught).toBeInstanceOf(WarningError);
    const message = (caught as WarningError).message;
    expect(message).toContain('áudio deste link');
    expect(message).toContain('recusando pedidos deste servidor');
    expect(message).not.toContain('/api/jobs');
    // E a mensagem sobrevive ao filtro público.
    expect(sanitizePublicErrorMessage(message)).toBe(message);
  });

  test('instância própria: configuração lida na chamada e prazo do chamador', async () => {
    expect(cobaltService.isConfigured()).toBe(false);
    process.env.COBALT_API_URL = 'https://instancia.exemplo.test/';
    expect(cobaltService.isConfigured()).toBe(true);

    let seenBody: Record<string, unknown> = {};
    globalThis.fetch = (async (_url: string | URL, init?: RequestInit) => {
      seenBody = JSON.parse(String(init?.body ?? '{}'));
      return Response.json({
        status: 'tunnel',
        url: 'https://instancia.exemplo.test/tunel/audio.mp3',
        filename: 'audio.mp3'
      });
    }) as unknown as typeof fetch;

    const result = await cobaltService.resolve('https://www.youtube.com/watch?v=abcdefghijk', {
      downloadMode: 'audio',
      audioFormat: 'mp3',
      videoQuality: '720',
      timeoutMs: 5_000
    });
    expect(result.status).toBe('tunnel');
    expect(seenBody.downloadMode).toBe('audio');
    expect(seenBody.videoQuality).toBe('720');
  });
});

/** Faixa resolvida sem rede: catálogo e busca falsos, um candidato só. */
function mockSpotifyTrack(candidateFailureKind: string): void {
  globalThis.fetch = (async (url: string | URL) => {
    if (String(url).includes('itunes.apple.com')) {
      return Response.json({
        results: [{
          trackName: 'Faixa Teste',
          artistName: 'Artista Teste',
          trackTimeMillis: 200_000,
          artworkUrl100: 'https://exemplo.test/100x100.jpg'
        }]
      });
    }
    return new Response('erro', { status: 500 });
  }) as unknown as typeof fetch;
  youtubeService.search = (async () => ({
    data: [{
      id: 'abcdefghijk',
      titulo: 'Artista Teste - Faixa Teste official audio',
      segundos: 200,
      canal: 'Artista Teste - Topic'
    }]
  })) as unknown as typeof youtubeService.search;
  ytDlpService.downloadAudioBest = async () => {
    const error = new WarningError('Não foi possível baixar o áudio deste link.', 502) as
      WarningError & { failureKind?: string };
    error.failureKind = candidateFailureKind;
    throw error;
  };
  invidiousService.getStreams = async () => {
    throw new WarningError('Não foi possível obter esta mídia agora.', 502);
  };
}

describe('spotify: primeira falha já diz a causa', () => {
  test('circuito fechado e alternativa recusando: recusa, não genérico', async () => {
    mockSpotifyTrack('extraction');
    let caught: unknown;
    try {
      await spotifyService.downloadByName('Faixa Teste recusa');
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(WarningError);
    expect((caught as WarningError).statusCode).toBe(502);
    expect((caught as WarningError).message).toBe(spotifyOriginFailureMessage(false, 'refused'));
    expect((caught as WarningError).message).not.toContain('/api/jobs');
    expect(sanitizePublicErrorMessage((caught as WarningError).message))
      .toBe((caught as WarningError).message);
  });

  test('prazo sem tempo para a alternativa: prazo, sugerindo trabalho só fora dele', async () => {
    mockSpotifyTrack('extraction');
    // Restante abaixo do mínimo da alternativa (12s), acima do
    // mínimo para tentar o candidato (8s): a alternativa nem entra.
    let caught: unknown;
    try {
      await spotifyService.downloadByName('Faixa Teste prazo', { deadlineMs: 11_000 });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(WarningError);
    expect((caught as WarningError).statusCode).toBe(504);
    expect((caught as WarningError).message).toBe(spotifyOriginFailureMessage(false, 'timeout'));
    expect((caught as WarningError).message).toContain('POST /api/jobs');

    youtubeOriginCircuit.resetForTests();
    youtubeMirrorCircuit.resetForTests();
    clearSpotifyDownloadCache();
    caught = undefined;
    try {
      await spotifyService.downloadByName('Faixa Teste prazo trabalho', {
        signal: new AbortController().signal,
        deadlineMs: 11_000
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(WarningError);
    expect((caught as WarningError).statusCode).toBe(504);
    expect((caught as WarningError).message).toBe(spotifyOriginFailureMessage(true, 'timeout'));
    expect((caught as WarningError).message).not.toContain('/api/jobs');
  });

  test('causa desconhecida continua genérica, sem inventar recusa', async () => {
    mockSpotifyTrack('conversion');
    let caught: unknown;
    try {
      await spotifyService.downloadByName('Faixa Teste desconhecida');
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(WarningError);
    expect((caught as WarningError).message).toBe(spotifyOriginFailureMessage(false, 'failed'));
  });
});

describe('instância própria: qualidade pedida é respeitada', () => {
  async function captureOwnInstanceOptions(
    type: 'video' | 'audio',
    quality: string
  ): Promise<Record<string, unknown>> {
    youtubeOriginCircuit.resetForTests();
    youtubeMirrorCircuit.resetForTests();
    ownInstanceCircuit.resetForTests();
    // Origem recusando: o pedido vai direto para a alternativa.
    youtubeOriginCircuit.recordFailure();
    youtubeOriginCircuit.recordFailure();
    process.env.COBALT_API_URL = 'https://instancia.exemplo.test/';
    let seen: Record<string, unknown> = {};
    cobaltService.resolve = (async (_url: string, options: Record<string, unknown> = {}) => {
      seen = options;
      throw new WarningError('Não foi possível obter esta mídia agora.', 502);
    }) as unknown as typeof cobaltService.resolve;
    invidiousService.getStreams = async () => {
      throw new WarningError('Não foi possível obter esta mídia agora.', 502);
    };
    let caught: unknown;
    try {
      await new DownloaderService().processDownload(
        { url: 'https://www.youtube.com/watch?v=abcdefghijk', platform: 'youtube', type, quality },
        { baseUrl: 'http://localhost' }
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(WarningError);
    expect((caught as WarningError).message).toContain('recusando pedidos deste servidor');
    return seen;
  }

  test('vídeo 360 e áudio 320 chegam à instância; 192 não ultrapassa o teto', async () => {
    const video = await captureOwnInstanceOptions('video', '360');
    expect(video.downloadMode).toBe('auto');
    expect(video.videoQuality).toBe('360');

    const audio = await captureOwnInstanceOptions('audio', '320');
    expect(audio.downloadMode).toBe('audio');
    expect(audio.audioBitrate).toBe('320');

    // A instância não aceita 192: o maior valor dentro do teto é
    // 128 (256 ultrapassaria o pedido).
    const audio192 = await captureOwnInstanceOptions('audio', '192');
    expect(audio192.audioBitrate).toBe('128');
  });

  test('mapeamento cobre todo o contrato, sem passar do teto', () => {
    for (const quality of ['360', '480', '720', '1080']) {
      expect(ownInstanceVideoQuality(quality)).toBe(quality);
    }
    expect(ownInstanceVideoQuality(undefined)).toBe('720');
    expect(ownInstanceAudioBitrate('128')).toBe('128');
    expect(ownInstanceAudioBitrate('192')).toBe('128');
    expect(ownInstanceAudioBitrate('320')).toBe('320');
    // Sem pedido, o padrão do recurso é 192: mesmo mapeamento.
    expect(ownInstanceAudioBitrate(undefined)).toBe('128');
  });

  test('bitrate mapeado chega no corpo da consulta à instância', async () => {
    process.env.COBALT_API_URL = 'https://instancia.exemplo.test/';
    let seenBody: Record<string, unknown> = {};
    globalThis.fetch = (async (_url: string | URL, init?: RequestInit) => {
      seenBody = JSON.parse(String(init?.body ?? '{}'));
      return Response.json({
        status: 'tunnel',
        url: 'https://instancia.exemplo.test/tunel/audio.mp3',
        filename: 'audio.mp3'
      });
    }) as unknown as typeof fetch;
    await cobaltService.resolve('https://www.youtube.com/watch?v=abcdefghijk', {
      downloadMode: 'audio',
      audioFormat: 'mp3',
      audioBitrate: ownInstanceAudioBitrate('320'),
      videoQuality: ownInstanceVideoQuality('1080'),
      timeoutMs: 5_000
    });
    expect(seenBody.audioBitrate).toBe('320');
    expect(seenBody.videoQuality).toBe('1080');
  });
});

describe('trabalho de vídeo: mensagem do recurso vence o teto da fila', () => {
  test('orçamento interno com folga sob o teto da fila de downloads', () => {
    const queueTimeoutMs = jobQueue.getConfig('download').timeoutMs;
    // Sem folga, os dois relógios venciam juntos e o erro virava o
    // genérico da fila.
    expect(youtubeDownloadBudgetMs(true, 'video')).toBeLessThanOrEqual(queueTimeoutMs - 5_000);
    // A busca do play já gasta parte do orçamento: o total continua
    // abaixo do teto da fila.
    expect(10_000 + youtubeDownloadBudgetMs(true, 'video', 10_000))
      .toBeLessThanOrEqual(queueTimeoutMs - 5_000);
    // Busca muito lenta: o piso do orçamento não empurra o total
    // para cima do teto da fila.
    expect(75_000 + youtubeDownloadBudgetMs(true, 'video', 75_000))
      .toBeLessThanOrEqual(queueTimeoutMs - 5_000);
    expect(youtubeDownloadBudgetMs(true, 'audio')).toBeLessThan(queueTimeoutMs);
    // Fora do trabalho, teto síncrono que cabe a entrega real pela
    // alternativa (resolver + baixar + converter música longa pelo
    // espelho passou de 28s medidos).
    expect(youtubeDownloadBudgetMs(false, 'video')).toBe(52_000);
    expect(youtubeDownloadBudgetMs(false, 'audio')).toBe(42_000);
  });
});
