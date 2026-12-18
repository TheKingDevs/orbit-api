import { describe, expect, test } from 'bun:test';
import { isInstagramVideoUrl, mediaTypeMismatch } from '@utils/mediaMismatch.util';
import { extractShortcode } from '@services/instagramPhoto.service';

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
