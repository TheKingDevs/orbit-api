import { describe, expect, test } from 'bun:test';
import { isInstagramVideoUrl, mediaTypeMismatch } from '@utils/mediaMismatch.util';
import { extractShortcode } from '@services/instagramPhoto.service';
import { isFacebookVideoUrl, parseFacebookPublicPage } from '@utils/facebookPublic.util';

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
