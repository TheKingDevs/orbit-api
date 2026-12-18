import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { WarningError } from '@errors/index';
import { handleRouteError } from '@middlewares/errorHandler';
import { DownloaderService, clearResolvedDownloadCache, youtubeFailureMessage } from '@services/downloader.service';
import { spotifyOriginFailureMessage } from '@services/spotify.service';
import { cobaltService } from '@services/cobalt.service';
import { invidiousService } from '@services/invidious.service';
import { ytDlpService } from '@services/ytdlp.service';
import { JobQueue } from '@services/jobQueue.service';
import {
  OriginCircuit,
  ownInstanceCircuit,
  youtubeMirrorCircuit,
  youtubeOriginCircuit
} from '@utils/originCircuit.util';
import { sanitizePublicErrorMessage } from '@utils/publicErrorMessage.util';

const originalFetch = globalThis.fetch;
const originalDownloadAudioMp3 = ytDlpService.downloadAudioMp3;
const originalGetStreams = invidiousService.getStreams;
const originalCobaltUrl = process.env.COBALT_API_URL;

beforeEach(() => {
  clearResolvedDownloadCache();
  youtubeOriginCircuit.resetForTests();
  youtubeMirrorCircuit.resetForTests();
  ownInstanceCircuit.resetForTests();
  delete process.env.COBALT_API_URL;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  ytDlpService.downloadAudioMp3 = originalDownloadAudioMp3;
  invidiousService.getStreams = originalGetStreams;
  if (originalCobaltUrl === undefined) delete process.env.COBALT_API_URL;
  else process.env.COBALT_API_URL = originalCobaltUrl;
  clearResolvedDownloadCache();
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
