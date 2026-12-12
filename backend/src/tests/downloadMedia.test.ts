import { describe, expect, test } from 'bun:test';
import { pickFormat } from '@services/ytdlp.service';
import {
  extractTwitterStatus,
  normalizeDriveResponse,
  normalizeThreadsResponse,
  normalizeTwitterResponse
} from '@services/btchDownloader.service';

describe('Escolha de formato de vídeo (com som)', () => {
  test('prefere o progressivo combinado ao fluxo adaptativo mudo', () => {
    // Formatos como os de Reel/vídeo social: áudio separado, vídeo
    // mudo em várias resoluções e progressivos sem codecs declarados.
    const choice = pickFormat({
      formats: [
        { format_id: 'a', ext: 'm4a', vcodec: 'none', acodec: 'mp4a.40.5', url: 'https://cdn.example/audio.m4a' },
        { format_id: '1', ext: 'mp4', vcodec: null, acodec: null, url: 'https://cdn.example/prog-360.mp4' },
        { format_id: '2', ext: 'mp4', vcodec: null, acodec: null, url: 'https://cdn.example/prog-540.mp4' },
        { format_id: '3', ext: 'mp4', vcodec: null, acodec: null, url: 'https://cdn.example/prog-720.mp4' },
        { format_id: 'v720', ext: 'mp4', width: 720, height: 1280, vcodec: 'vp09', acodec: 'none', url: 'https://cdn.example/mudo-720.mp4' },
        { format_id: 'v1080', ext: 'mp4', width: 1080, height: 1920, vcodec: 'vp09', acodec: 'none', url: 'https://cdn.example/mudo-1080.mp4' }
      ]
    }, 'video');
    expect(choice?.url).toBe('https://cdn.example/prog-720.mp4');
    expect(choice?.hasAudio).toBe(true);
    expect(choice?.needsMux).toBeFalsy();
  });

  test('sd/hd: escolhe o hd combinado', () => {
    const choice = pickFormat({
      formats: [
        { format_id: 'a', ext: 'm4a', vcodec: 'none', acodec: 'mp4a', url: 'https://cdn.example/audio.m4a' },
        { format_id: 'sd', ext: 'mp4', quality: -3, vcodec: null, acodec: null, url: 'https://cdn.example/sd.mp4' },
        { format_id: 'hd', ext: 'mp4', quality: -2, vcodec: null, acodec: null, url: 'https://cdn.example/hd.mp4' },
        { format_id: 'v', ext: 'mp4', width: 1080, height: 1080, vcodec: 'vp09', acodec: 'none', url: 'https://cdn.example/mudo.mp4' }
      ]
    }, 'video');
    expect(choice?.url).toBe('https://cdn.example/hd.mp4');
    expect(choice?.hasAudio).toBe(true);
  });

  test('só fluxos separados: marca para montagem em vez de entregar mudo', () => {
    const choice = pickFormat({
      formats: [
        { format_id: '18', ext: 'mp4', width: 640, height: 360, vcodec: 'avc1', acodec: 'mp4a', url: 'https://cdn.example/combinado-360.mp4' },
        { format_id: '137', ext: 'mp4', width: 1920, height: 1080, vcodec: 'avc1', acodec: 'none', url: 'https://cdn.example/mudo-1080.mp4' },
        { format_id: '140', ext: 'm4a', vcodec: 'none', acodec: 'mp4a', url: 'https://cdn.example/audio.m4a' }
      ]
    }, 'video');
    expect(choice?.needsMux).toBe(true);
    expect(choice?.hasAudio).toBe(false);
  });

  test('combinado em boa resolução dispensa montagem', () => {
    const choice = pickFormat({
      formats: [
        { format_id: '22', ext: 'mp4', width: 1280, height: 720, vcodec: 'avc1', acodec: 'mp4a', url: 'https://cdn.example/combinado-720.mp4' },
        { format_id: '137', ext: 'mp4', width: 1920, height: 1080, vcodec: 'avc1', acodec: 'none', url: 'https://cdn.example/mudo-1080.mp4' },
        { format_id: '140', ext: 'm4a', vcodec: 'none', acodec: 'mp4a', url: 'https://cdn.example/audio.m4a' }
      ]
    }, 'video');
    expect(choice?.url).toBe('https://cdn.example/combinado-720.mp4');
    expect(choice?.hasAudio).toBe(true);
  });
});

describe('Normalização Threads/Drive/X', () => {
  test('Threads vídeo vira downloadUrl + media', () => {
    const result = normalizeThreadsResponse({
      status: true, type: 'video',
      video: 'https://cdn.example/video.mp4',
      download: 'https://cdn.example/video.mp4'
    });
    expect(result.downloadUrl).toBe('https://cdn.example/video.mp4');
    expect(result.mediaType).toBe('video');
    expect(result.total).toBe(1);
  });

  test('Threads imagem com type=video é erro real', () => {
    expect(() => normalizeThreadsResponse(
      { status: true, type: 'image', image: 'https://cdn.example/foto.jpg' },
      'video'
    )).toThrow();
  });

  test('Threads sem mídia é erro, não sucesso vazio', () => {
    expect(() => normalizeThreadsResponse({ status: true, type: 'image' })).toThrow();
  });

  test('Drive unifica nome, tamanho, download e prévia', () => {
    const result = normalizeDriveResponse(
      {
        success: true,
        data: {
          filename: 'arquivo.pdf',
          filesize: '107.44 KB',
          downloadUrl: 'https://drive.usercontent.google.com/download?id=ABC123&export=download'
        }
      },
      'https://drive.google.com/file/d/ABC123/view?usp=sharing'
    );
    expect(result.filename).toBe('arquivo.pdf');
    expect(result.previewUrl).toBe('https://drive.google.com/file/d/ABC123/preview');
    expect(result.downloadUrl).toContain('ABC123');
  });

  test('X: sucesso vazio do provedor vira erro', () => {
    expect(() => normalizeTwitterResponse(
      { status: true, title: '', url: [{}, {}], creator: '@alguem' }
    )).toThrow();
  });

  test('X: extrai usuário e id da publicação', () => {
    expect(extractTwitterStatus('https://x.com/govbr/status/2131721751050780869'))
      .toEqual({ user: 'govbr', id: '2131721751050780869' });
    expect(extractTwitterStatus('https://example.com/govbr/status/123')).toBeUndefined();
  });
});
