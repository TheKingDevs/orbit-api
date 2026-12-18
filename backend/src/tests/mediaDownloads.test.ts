import { describe, expect, test } from 'bun:test';
import { isInstagramVideoUrl, mediaTypeMismatch } from '@utils/mediaMismatch.util';
import { extractShortcode } from '@services/instagramPhoto.service';
import { facebookPhotoId, facebookPublicAttempts, isFacebookPhotoUrl, isFacebookVideoUrl, parseFacebookPublicPage } from '@utils/facebookPublic.util';
import { DownloaderService, clearResolvedDownloadCache } from '@services/downloader.service';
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

  test('identificador da foto nos formatos diretos', () => {
    expect(facebookPhotoId('https://www.facebook.com/photo/?fbid=1332383135693845&set=pcb.1332384532360372'))
      .toBe('1332383135693845');
    expect(facebookPhotoId('https://www.facebook.com/photo.php?fbid=1332383135693845'))
      .toBe('1332383135693845');
    expect(facebookPhotoId('https://m.facebook.com/photo.php?fbid=1332383135693845&set=a.123'))
      .toBe('1332383135693845');
    expect(facebookPhotoId('https://www.facebook.com/pagina/photos/1332383135693845/'))
      .toBe('1332383135693845');
    expect(facebookPhotoId('https://www.facebook.com/pagina/photos/a.1332384532360372/1332383135693845'))
      .toBe('1332383135693845');
    expect(isFacebookPhotoUrl('https://www.facebook.com/photo/?fbid=1332383135693845')).toBe(true);
    // Sem identificador numérico não é formato de foto: nada de
    // montar endereço de leitura com texto livre do link.
    expect(facebookPhotoId('https://www.facebook.com/photo/?fbid=abc')).toBeUndefined();
    expect(facebookPhotoId('https://www.facebook.com/photo/')).toBeUndefined();
    expect(facebookPhotoId('https://www.facebook.com/pagina/posts/pfbid02abc')).toBeUndefined();
    expect(facebookPhotoId('https://exemplo.com/photo/?fbid=1332383135693845')).toBeUndefined();
  });

  test('leitura da foto começa pelo endereço móvel básico', () => {
    const attempts = facebookPublicAttempts(
      'https://www.facebook.com/photo/?fbid=1332383135693845&set=pcb.1332384532360372'
    );
    expect(attempts[0]).toEqual({
      url: 'https://mbasic.facebook.com/photo.php?fbid=1332383135693845',
      reader: 'preview'
    });
    expect(attempts[1].url).toContain('www.facebook.com/photo/');
    expect(attempts[2]).toEqual({
      url: 'https://m.facebook.com/photo/?fbid=1332383135693845&set=pcb.1332384532360372',
      reader: 'mobile'
    });
    // Publicação comum mantém a ordem de antes.
    const post = facebookPublicAttempts('https://www.facebook.com/pagina/posts/pfbid02abc');
    expect(post[0].url).toContain('www.facebook.com/pagina/posts/');
    expect(post[1].url).toContain('m.facebook.com/pagina/posts/');
  });

  test('página da foto: frase genérica não vira título, autor e legenda reais', () => {
    const media = parseFacebookPublicPage(
      '<meta property="og:type" content="article">'
      + '<meta property="og:title" content="Página Exemplo - Festa da cidade">'
      + '<meta property="og:description" content="Página Exemplo adicionou uma nova foto.">'
      + '<meta property="og:url" content="https://www.facebook.com/pagina/photos/1332383135693845/">'
      + '<meta property="og:image" content="https://scontent.xx.fbcdn.net/v/t39/foto_n.jpg?stp=cp0_dst-jpg&amp;oh=abc">'
    );
    expect(media.imageUrl).toContain('foto_n.jpg');
    expect(media.author).toBe('Página Exemplo');
    expect(media.title).toBe('Festa da cidade');
    expect(media.hasVideoStream).toBe(false);

    const semLegenda = parseFacebookPublicPage(
      '<meta property="og:title" content="Página Exemplo">'
      + '<meta property="og:description" content="Página Exemplo adicionou uma nova foto.">'
      + '<meta property="og:image" content="https://scontent.xx.fbcdn.net/v/t39/foto_n.jpg?oh=abc">'
    );
    expect(semLegenda.author).toBe('Página Exemplo');
    expect(semLegenda.title).toBeUndefined();
  });

  test('fluxo: photo/?fbid= entrega a imagem e vídeo responde 422 simples', async () => {
    // Com proxy de egresso configurado, a busca segura usa o fetch
    // global (mockável); sem ele, o caminho fixa o DNS direto.
    const originalProxy = process.env.HTTPS_PROXY;
    const originalFetch = globalThis.fetch;
    process.env.HTTPS_PROXY = 'http://127.0.0.1:9';
    const requested: string[] = [];
    globalThis.fetch = (async (input: string | URL) => {
      const href = String(input);
      requested.push(href);
      if (href.startsWith('https://mbasic.facebook.com/photo.php?fbid=')) {
        return new Response(
          '<meta property="og:type" content="article">'
          + '<meta property="og:title" content="Página Exemplo - Festa da cidade">'
          + '<meta property="og:description" content="Página Exemplo adicionou uma nova foto.">'
          + '<meta property="og:image" content="https://scontent.xx.fbcdn.net/v/t39/foto_n.jpg?stp=cp0_dst-jpg&amp;oh=abc">',
          { headers: { 'content-type': 'text/html' } }
        );
      }
      // O formato photo/ no endereço principal só devolve login.
      return new Response('', {
        status: 302,
        headers: { location: 'https://www.facebook.com/login/' }
      });
    }) as typeof fetch;
    try {
      clearResolvedDownloadCache();
      const service = new DownloaderService();
      const url = 'https://www.facebook.com/photo/?fbid=1332383135693845&set=pcb.1332384532360372';
      const result = await service.processDownload(
        { url, platform: 'facebook', type: 'image' },
        { baseUrl: 'http://localhost:3000' }
      );
      expect(result.success).toBe(true);
      expect(result.mediaType).toBe('image');
      expect(result.downloadUrl).toContain('/storage/');
      expect(result.metadata?.title).toBe('Festa da cidade');
      expect(result.metadata?.author).toBe('Página Exemplo');
      expect(requested[0]).toBe('https://mbasic.facebook.com/photo.php?fbid=1332383135693845');

      const videoError = await service.processDownload(
        { url, platform: 'facebook', type: 'video' },
        { baseUrl: 'http://localhost:3000' }
      ).then(() => null, (error: any) => error);
      expect(videoError?.statusCode).toBe(422);
      expect(videoError?.message).toBe('Esta publicação é uma imagem. Use type=image.');
    } finally {
      globalThis.fetch = originalFetch;
      clearResolvedDownloadCache();
      if (originalProxy === undefined) delete process.env.HTTPS_PROXY;
      else process.env.HTTPS_PROXY = originalProxy;
    }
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
