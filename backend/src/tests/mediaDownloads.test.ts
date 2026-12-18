import { describe, expect, test } from 'bun:test';
import { isInstagramVideoUrl, mediaTypeMismatch } from '@utils/mediaMismatch.util';
import { extractShortcode } from '@services/instagramPhoto.service';
import { isFacebookVideoUrl, parseFacebookPublicPage } from '@utils/facebookPublic.util';
import { driveFilenameFromDisposition, extractDriveFileId, extractDriveResourceKey, isDriveFolderUrl, pickTwitterVideoVariant } from '@services/btchDownloader.service';
import { isSoundCloudShortUrl, normalizeSoundCloudTrackUrl } from '@utils/soundcloudUrl.util';

describe('Instagram foto e álbum', () => {
  test('carrossel pedido como imagem é 422 simples de álbum', () => {
    const error = mediaTypeMismatch('album');
    expect(error.statusCode).toBe(422);
    expect(error.message).toBe('Esta publicação é um álbum. Use type=album.');
    expect(mediaTypeMismatch('image').message)
      .toBe('Esta publicação é uma imagem. Use type=image.');
  });

  test('link com usuário antes do tipo continua reconhecido', () => {
    expect(extractShortcode('https://www.instagram.com/nasa/p/Dg74rqNj37P/')).toBe('Dg74rqNj37P');
    expect(extractShortcode('https://www.instagram.com/nasa/reel/ABC12345/')).toBe('ABC12345');
    expect(isInstagramVideoUrl('https://www.instagram.com/nasa/reel/ABC12345/')).toBe(true);
    expect(isInstagramVideoUrl('https://www.instagram.com/nasa/p/ABC12345/')).toBe(false);
  });
});

describe('Facebook foto pública', () => {
  test('foto com og:type de vídeo, sem fluxo: imagem, legenda e autor reais', () => {
    const media = parseFacebookPublicPage(
      '<meta property="og:type" content="video.other">'
      + '<meta property="og:title" content="Maria Silva">'
      + '<meta property="og:description" content="Aniversário em família">'
      + '<meta property="og:image:alt" content="Maria Silva">'
      + '<meta property="og:image" content="https://scontent.xx.fbcdn.net/v/t39/foto_n.jpg?stp=dst-jpg_tt6&amp;ctp=p600x600&amp;oh=abc">'
    );
    expect(media.imageUrl).toContain('foto_n.jpg');
    expect(media.imageUrl).not.toContain('ctp=');
    expect(media.hasVideoStream).toBe(false);
    expect(media.title).toBe('Aniversário em família');
    expect(media.author).toBe('Maria Silva');
  });

  test('logotipo da página de login não é foto da publicação', () => {
    const media = parseFacebookPublicPage(
      '<meta property="og:title" content="Log into Facebook">'
      + '<meta property="og:image" content="https://static.xx.fbcdn.net/rsrc.php/logo.png">'
    );
    expect(media.imageUrl).toBeUndefined();
    expect(media.title).toBeUndefined();
  });

  test('formatos de link de vídeo e de foto', () => {
    expect(isFacebookVideoUrl('https://www.facebook.com/share/v/abc123/')).toBe(true);
    expect(isFacebookVideoUrl('https://www.facebook.com/share/r/abc123/')).toBe(true);
    expect(isFacebookVideoUrl('https://www.facebook.com/reel/123456/')).toBe(true);
    expect(isFacebookVideoUrl('https://fb.watch/abc123/')).toBe(true);
    expect(isFacebookVideoUrl('https://www.facebook.com/share/p/abc123/')).toBe(false);
    expect(isFacebookVideoUrl('https://www.facebook.com/photo/?fbid=123456')).toBe(false);
  });
});

describe('Twitter/X vídeo reproduzível', () => {
  test('variante larga demais e lista de reprodução ficam fora', () => {
    const base = 'https://video.twimg.com/amplify_video/1/vid/avc1';
    const picked = pickTwitterVideoVariant({
      formats: [
        { container: 'm3u8', url: 'https://video.twimg.com/amplify_video/1/pl/lista.m3u8?tag=29' },
        { bitrate: 256000, codec: 'h264', container: 'mp4', url: `${base}/634x270/a.mp4?tag=29` },
        { bitrate: 2176000, codec: 'h264', container: 'mp4', url: `${base}/1692x720/b.mp4?tag=29` },
        { bitrate: 10368000, codec: 'h264', container: 'mp4', url: `${base}/2538x1080/c.mp4?tag=29` },
        { bitrate: 25128000, codec: 'h264', container: 'mp4', url: `${base}/3840x1634/d.mp4?tag=29` }
      ],
      variants: [
        { bitrate: 0, content_type: 'application/x-mpegURL', url: 'https://video.twimg.com/amplify_video/1/pl/lista.m3u8?tag=29' }
      ]
    });
    expect(picked).toBe(`${base}/1692x720/b.mp4?tag=29`);
  });

  test('só variantes grandes: a menor delas', () => {
    const base = 'https://video.twimg.com/amplify_video/1/vid/avc1';
    expect(pickTwitterVideoVariant({
      variants: [
        { bitrate: 8000000, content_type: 'video/mp4', url: `${base}/1920x1080/a.mp4` },
        { bitrate: 20000000, content_type: 'video/mp4', url: `${base}/3840x2160/b.mp4` }
      ]
    })).toBe(`${base}/1920x1080/a.mp4`);
  });
});

describe('Google Drive link natural', () => {
  test('formatos de link do mesmo arquivo', () => {
    const id = '1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms';
    expect(extractDriveFileId(`https://drive.google.com/file/d/${id}/view?usp=sharing`)).toBe(id);
    expect(extractDriveFileId(`https://drive.google.com/open?id=${id}`)).toBe(id);
    expect(extractDriveFileId(`https://drive.google.com/uc?export=download&id=${id}`)).toBe(id);
    expect(extractDriveResourceKey(`https://drive.google.com/file/d/${id}/view?resourcekey=abc-123`))
      .toBe('abc-123');
    expect(isDriveFolderUrl('https://drive.google.com/drive/folders/abc123')).toBe(true);
    expect(isDriveFolderUrl(`https://drive.google.com/file/d/${id}/view`)).toBe(false);
  });

  test('nome real do arquivo com acento', () => {
    expect(driveFilenameFromDisposition("attachment; filename*=UTF-8''relat%C3%B3rio%20final.pdf"))
      .toBe('relatório final.pdf');
    expect(driveFilenameFromDisposition('attachment; filename="daily-20220516.csv"'))
      .toBe('daily-20220516.csv');
  });
});

describe('SoundCloud caminho da faixa', () => {
  test('slug com parâmetros de compartilhamento vira link canônico', () => {
    expect(normalizeSoundCloudTrackUrl(
      'https://soundcloud.com/tbomusic2026/naruto-shippuden-same-fire-in?si=abc&utm_source=clipboard'
    )).toBe('https://soundcloud.com/tbomusic2026/naruto-shippuden-same-fire-in');
    expect(normalizeSoundCloudTrackUrl('https://m.soundcloud.com/forss/flickermood?in=forss/sets/x'))
      .toBe('https://soundcloud.com/forss/flickermood');
    expect(normalizeSoundCloudTrackUrl('https://soundcloud.com/artista/faixa/s-segredo123'))
      .toBe('https://soundcloud.com/artista/faixa/s-segredo123');
    expect(isSoundCloudShortUrl('https://on.soundcloud.com/abc123')).toBe(true);
  });

  test('álbum e perfil são erro simples, não extração longa', () => {
    expect(() => normalizeSoundCloudTrackUrl('https://soundcloud.com/artista/sets/album-novo'))
      .toThrow(expect.objectContaining({ statusCode: 422 }));
    expect(() => normalizeSoundCloudTrackUrl('https://soundcloud.com/artista'))
      .toThrow(expect.objectContaining({ statusCode: 422 }));
    expect(() => normalizeSoundCloudTrackUrl('https://soundcloud.com/discover'))
      .toThrow(expect.objectContaining({ statusCode: 422 }));
  });
});
