import { describe, expect, test } from 'bun:test';
import { VIDEO_720_SELECTOR, videoSelector } from '@services/ytdlp.service';
import { ValidatorUtil } from '@utils/validator.util';
import { downloadCacheKey } from '@services/downloader.service';
import { pickTikTokVideoUrl } from '@services/downloader.service';
import {
  pickTwitterVideoVariant,
  upgradeTwitterPhotoUrl
} from '@services/btchDownloader.service';

/**
 * Ponto de equilíbrio velocidade/qualidade: rápido primeiro, com
 * piso de qualidade mediana — nada de qualidade ruim para ganhar
 * tempo, nada de qualidade máxima custando minutos.
 */
describe('equilíbrio velocidade/qualidade', () => {
  test('vídeo com som: teto 720p, fragmentos (HLS) antes de HTTPS', () => {
    // 720p por HTTPS levou ~49s medidos (conexão única estrangulada);
    // o mesmo 720p em fragmentos levou ~27s, igual ao antigo 480p.
    expect(VIDEO_720_SELECTOR).toContain('height<=720');
    expect(VIDEO_720_SELECTOR).not.toContain('height<=480');
    expect(VIDEO_720_SELECTOR).not.toContain('height<=1080');
    const hls = VIDEO_720_SELECTOR.indexOf('protocol*=m3u8');
    const https = VIDEO_720_SELECTOR.indexOf('/bv*[ext=mp4][height<=720][vcodec^=avc1]/');
    expect(hls).toBeGreaterThanOrEqual(0);
    expect(https).toBeGreaterThan(hls);
  });

  test('TikTok: prefere a variante HD sem marca d\'água', () => {
    // Medido ao vivo: comum 576×1024 (~256k) vs HD 1080×1920
    // (~1.060k), ainda leve e entregue por referência.
    expect(pickTikTokVideoUrl({
      play: 'https://cdn.example/comum.mp4',
      hdplay: 'https://cdn.example/hd.mp4',
      wmplay: 'https://cdn.example/marca.mp4'
    })).toBe('https://cdn.example/hd.mp4');
  });

  test('TikTok: sem HD cai para a comum, marca d\'água só no fim', () => {
    expect(pickTikTokVideoUrl({
      play: 'https://cdn.example/comum.mp4',
      wmplay: 'https://cdn.example/marca.mp4'
    })).toBe('https://cdn.example/comum.mp4');
    expect(pickTikTokVideoUrl({
      hdplay: '',
      play: null,
      wmplay: 'https://cdn.example/marca.mp4'
    })).toBe('https://cdn.example/marca.mp4');
    expect(pickTikTokVideoUrl({})).toBeUndefined();
    expect(pickTikTokVideoUrl({
      hdplay: 'http://cdn.example/inseguro.mp4',
      play: 'https://cdn.example/comum.mp4'
    })).toBe('https://cdn.example/comum.mp4');
  });

  test('X: foto sem tamanho vira tamanho original', () => {
    expect(upgradeTwitterPhotoUrl('https://pbs.twimg.com/media/ABC123.jpg'))
      .toBe('https://pbs.twimg.com/media/ABC123.jpg?name=orig');
    expect(upgradeTwitterPhotoUrl('https://pbs.twimg.com/media/ABC123.jpg?format=jpg'))
      .toBe('https://pbs.twimg.com/media/ABC123.jpg?format=jpg&name=orig');
  });

  test('X: foto que já traz tamanho e outros hosts ficam como estão', () => {
    const original = 'https://pbs.twimg.com/media/ABC123.jpg?name=orig';
    expect(upgradeTwitterPhotoUrl(original)).toBe(original);
    const other = 'https://example.com/media/ABC123.jpg';
    expect(upgradeTwitterPhotoUrl(other)).toBe(other);
  });

  test('X: vídeo escolhe a variante de maior bitrate', () => {
    expect(pickTwitterVideoVariant({
      formats: [
        { bitrate: 256000, url: 'https://video.twimg.com/baixa.mp4' },
        { bitrate: 2176000, url: 'https://video.twimg.com/alta.mp4' },
        { bitrate: 832000, url: 'https://video.twimg.com/media.mp4' }
      ]
    })).toBe('https://video.twimg.com/alta.mp4');
  });

  test('X: sem variantes utilizáveis, mantém a URL principal', () => {
    expect(pickTwitterVideoVariant({})).toBeUndefined();
    expect(pickTwitterVideoVariant({
      variants: [
        { bitrate: 0, url: 'https://video.twimg.com/sem-bitrate.mp4' },
        { bitrate: 9999999, url: 'https://example.com/fora.mp4' }
      ]
    })).toBeUndefined();
  });
});


describe('quality do YTDL/Play', () => {
  test('vídeo aceita teto de altura e áudio aceita bitrate, fora disso é erro simples', () => {
    const video = ValidatorUtil.validateDownloadPayload({
      url: 'https://www.youtube.com/watch?v=kJQP7kiw5Fk', platform: 'youtube', type: 'video', quality: '480'
    });
    expect(video.quality).toBe('480');
    const audio = ValidatorUtil.validateDownloadPayload({
      url: 'https://www.youtube.com/watch?v=kJQP7kiw5Fk', platform: 'youtube', type: 'audio', quality: 320
    });
    expect(audio.quality).toBe('320');
    for (const payload of [
      { type: 'video' as const, quality: '999' },
      { type: 'audio' as const, quality: '720' }
    ]) {
      try {
        ValidatorUtil.validateDownloadPayload({
          url: 'https://www.youtube.com/watch?v=kJQP7kiw5Fk', platform: 'youtube', ...payload
        });
        throw new Error('deveria ter rejeitado');
      } catch (error: any) {
        expect(JSON.stringify(error.details)).toContain('quality');
      }
    }
  });

  test('seletor respeita o teto pedido em todas as reservas', () => {
    const selector = videoSelector(480);
    expect(selector).toContain('height<=480');
    expect(selector).not.toContain('height<=720');
    expect(selector.split('/').every(part => part.includes('height<=480'))).toBe(true);
    expect(videoSelector(720)).toBe(VIDEO_720_SELECTOR);
  });

  test('qualidade diferente não reaproveita o cache da anterior', () => {
    const base = { url: 'https://youtu.be/kJQP7kiw5Fk', platform: 'youtube' as const, type: 'video' as const };
    expect(downloadCacheKey({ ...base, quality: '360' }))
      .not.toBe(downloadCacheKey({ ...base, quality: '1080' }));
  });
});
