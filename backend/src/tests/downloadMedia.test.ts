import { describe, expect, test } from 'bun:test';
import { pickFormat } from '@services/ytdlp.service';
import {
  driveFileKind,
  extractTwitterStatus,
  normalizeDriveResponse,
  normalizeThreadsResponse,
  normalizeTwitterResponse,
  parseThreadsPublicPage
} from '@services/btchDownloader.service';
import { extractTikTokTitle } from '@services/downloader.service';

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

  test('Drive documento não tem prévia incorporada; mídia preview é o próprio arquivo', () => {
    const document = normalizeDriveResponse(
      {
        success: true,
        data: {
          filename: 'planilha.xlsx',
          filesize: '107.44 KB',
          downloadUrl: 'https://docs.google.com/spreadsheets/d/ABC123/export?format=xlsx'
        }
      },
      'https://docs.google.com/spreadsheets/d/ABC123/edit'
    );
    expect(document.filename).toBe('planilha.xlsx');
    expect(document.mediaType).toBe('file');
    expect(document.previewUrl).toBeUndefined();
    expect(document.downloadUrl).toContain('ABC123');

    const video = normalizeDriveResponse(
      { filename: 'video.mp4', download: 'https://drive.usercontent.google.com/download?id=XYZ789&export=download' },
      'https://drive.google.com/file/d/XYZ789/view'
    );
    expect(video.mediaType).toBe('video');
    expect(video.previewUrl).toBe(video.downloadUrl);
    expect(driveFileKind('foto.PNG')).toBe('image');
    expect(driveFileKind('audio.m4a')).toBe('audio');
    expect(driveFileKind('documento.pdf')).toBe('file');
  });

  test('Threads página pública: foto em tamanho real com texto e autor', () => {
    const parsed = parseThreadsPublicPage(
      '<meta property="og:type" content="article" />'
      + '<meta property="og:title" content="NASA (&#064;nasa) on Threads" />'
      + '<meta property="og:description" content="Happy equinox, Earthlings!" />'
      + '<meta property="og:image" content="https://scontent.cdninstagram.com/v/t51/foto_n.jpg?stp=dst-jpg_e35_tt6&amp;oh=abc" />'
      + '<meta property="og:image:width" content="4096" />'
      + '<meta property="og:image:height" content="3264" />'
    );
    expect(parsed.items).toHaveLength(1);
    expect(parsed.items[0].type).toBe('image');
    expect(parsed.items[0].width).toBe(4096);
    expect(parsed.title).toBe('Happy equinox, Earthlings!');
    expect(parsed.creator).toBe('@nasa');
  });

  test('Threads vídeo sem fluxo exposto não entrega a capa como mídia', () => {
    const parsed = parseThreadsPublicPage(
      '<meta property="og:type" content="video.other" />'
      + '<meta property="og:image" content="https://scontent.cdninstagram.com/v/t51/capa_n.jpg" />'
    );
    expect(parsed.items).toHaveLength(0);
    expect(parsed.declaredVideoWithoutStream).toBe(true);

    const withStream = parseThreadsPublicPage(
      '<meta property="og:type" content="video.other" />'
      + '<meta property="og:video:secure_url" content="https://video.xx.fbcdn.net/video.mp4?oh=abc" />'
      + '<meta property="og:image" content="https://scontent.cdninstagram.com/v/t51/capa_n.jpg" />'
    );
    expect(withStream.items[0].type).toBe('video');
    expect(withStream.items[0].thumbnail).toContain('capa_n.jpg');
  });

  test('Threads só miniatura do provedor é erro honesto, não foto', () => {
    expect(() => normalizeThreadsResponse({
      status: true,
      type: 'image',
      image: 'https://scontent.cdninstagram.com/v/t51/foto_n.jpg?stp=c0.0.100.100a_dst-jpg_e35_s150x150_tt6&oh=abc'
    })).toThrow(expect.objectContaining({ statusCode: 502 }));
  });

  test('TikTok título real vem da descrição; sem descrição, nada inventado', () => {
    expect(extractTikTokTitle({ title: '  Meu vídeo #teste  ' })).toBe('Meu vídeo #teste');
    expect(extractTikTokTitle({ title: '', content_desc: ['parte um', { desc: 'parte dois' }] }))
      .toBe('parte um parte dois');
    expect(extractTikTokTitle({ title: '', content_desc: [] })).toBeUndefined();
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
