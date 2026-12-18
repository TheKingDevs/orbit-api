import { afterEach, describe, expect, test } from 'bun:test';
import { spotifyOriginFailureMessage } from '@services/spotify.service';
import { invidiousService } from '@services/invidious.service';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('spotify como trabalho', () => {
  test('dentro do trabalho, o erro não sugere enviar como trabalho', () => {
    for (const kind of ['refused', 'timeout', 'failed'] as const) {
      const message = spotifyOriginFailureMessage(true, kind);
      expect(message).not.toContain('/api/jobs');
      expect(message).toContain('Tente novamente mais tarde.');
    }
  });

  test('fora do trabalho, só o prazo sugere o caminho assíncrono', () => {
    // Recusa conhecida: a alternativa de rede já foi tentada e o
    // trabalho repetiria o mesmo caminho, então não é sugerido.
    expect(spotifyOriginFailureMessage(false, 'refused')).not.toContain('/api/jobs');
    expect(spotifyOriginFailureMessage(false, 'refused')).toContain('recusando');
    expect(spotifyOriginFailureMessage(false, 'timeout')).toContain('POST /api/jobs');
  });

  test('espelho só de áudio resolve sem fluxo de vídeo', async () => {
    globalThis.fetch = (async (url: string | URL) => {
      const target = String(url);
      if (target.includes('instances.json')) {
        return Response.json([
          ['mirror.example.test', { api: true, type: 'https', monitor: { uptime: 99 } }]
        ]);
      }
      return Response.json({
        title: 'Faixa',
        lengthSeconds: 200,
        adaptiveFormats: [
          { itag: 140, url: 'https://rr1---sn-abc.googlevideo.com/videoplayback?itag=140' }
        ]
      });
    }) as unknown as typeof fetch;

    const streams = await invidiousService.getStreams('abcdefghijk', undefined, {
      audioOnly: true
    });
    expect(streams.audioUrl).toContain('googlevideo.com');
    expect(streams.videoUrl).toBe('');
  });
});
