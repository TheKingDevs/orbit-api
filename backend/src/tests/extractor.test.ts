import { afterEach, describe, expect, test } from 'bun:test';
import { extractCapCutMedia, capCutService } from '@services/capcut.service';
import { extractShortcode, pickPhotoUrl } from '@services/instagramPhoto.service';
import { extractSpotifyTrackId, rankSpotifyCandidates, spotifyService } from '@services/spotify.service';
import { pickFormat } from '@services/ytdlp.service';
import { cobaltService } from '@services/cobalt.service';
import { storageService } from '@services/storage.service';
import { downloadCapCutRoute } from '@routes/api/download/capcut';
import { downloadSpotifyRoute } from '@routes/api/download/spotify';
import { db } from '@utils/db.util';

const apiKey = db.getAllUsers().find(u => u.role === 'public')?.apiKey || process.env.PUBLIC_API_KEY || 'public-token';
const originalCapCutResolve = capCutService.resolveTemplate;
const originalSpotifyDownload = spotifyService.downloadTrack;
const originalSpotifyByName = spotifyService.downloadByName;
const originalRegisterRemote = storageService.registerRemote;

afterEach(() => {
  capCutService.resolveTemplate = originalCapCutResolve;
  spotifyService.downloadTrack = originalSpotifyDownload;
  spotifyService.downloadByName = originalSpotifyByName;
  storageService.registerRemote = originalRegisterRemote;
});

describe('Extrator CapCut', () => {
  test('extrai videoUrl do JSON SSR e o og:video como fallback', () => {
    const html = `<html><head>
      <meta property="og:video" content="https://v16-capcut.capcutcdn-us.com/fallback.mp4" />
      <meta property="og:title" content="Template de teste" />
    </head><body>
      <script>window.__data__ = {"videoUrl":"https:\\/\\/v16-capcut.capcutcdn-us.com\\/real.mp4"}</script>
    </body></html>`;
    const media = extractCapCutMedia(html);
    expect(media.videoUrl).toBe('https://v16-capcut.capcutcdn-us.com/real.mp4');
    expect(media.title).toBe('Template de teste');
  });

  test('usa og:video quando não há videoUrl no JSON', () => {
    const html = `<html><head>
      <meta property="og:video:secure_url" content="https://v16-capcut.capcutcdn-us.com/og.mp4" />
    </head></html>`;
    expect(extractCapCutMedia(html).videoUrl).toBe('https://v16-capcut.capcutcdn-us.com/og.mp4');
  });

  test('retorna undefined sem mídia na página', () => {
    expect(extractCapCutMedia('<html><body>nada aqui</body></html>').videoUrl).toBeUndefined();
  });
});

describe('Extrator de foto do Instagram', () => {
  test('extrai shortcode de p/reel/tv', () => {
    expect(extractShortcode('https://www.instagram.com/p/CxYQJO8xuC6/')).toBe('CxYQJO8xuC6');
    expect(extractShortcode('https://www.instagram.com/reel/DWK3Ku9jDpZ/')).toBe('DWK3Ku9jDpZ');
    expect(extractShortcode('https://www.instagram.com/')).toBeUndefined();
  });

  test('prefere a foto em tamanho original que corresponde ao id da mídia', () => {
    const mediaId = '123456789';
    const cacheKey = Buffer.from(mediaId, 'utf8').toString('base64');
    const html = `
      <img src="https://scontent.cdninstagram.com/v/t51.2885-15/e35/s640x640/aaa.jpg?ig_cache_key=${encodeURIComponent(cacheKey)}" />
      <img src="https://scontent.cdninstagram.com/v/t51.2885-15/e35/bbb.jpg?ig_cache_key=${encodeURIComponent(cacheKey)}" />
      <img src="https://scontent.cdninstagram.com/v/t51.2885-15/e35/ccc.jpg?ig_cache_key=AAAAAAAAAAAAAAAAAAAAAA%3D%3D" />
    `;
    expect(pickPhotoUrl(html, cacheKey)).toBe(
      `https://scontent.cdninstagram.com/v/t51.2885-15/e35/bbb.jpg?ig_cache_key=${encodeURIComponent(cacheKey)}`
    );
  });

  test('ignora foto de perfil', () => {
    const html = '<img src="https://scontent.cdninstagram.com/v/t51.2885-19/profile_pic.jpg" />';
    expect(pickPhotoUrl(html)).toBeUndefined();
  });
});

describe('Extrator Spotify', () => {
  test('extrai o id da faixa de URL web e URI', () => {
    expect(extractSpotifyTrackId('https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC')).toBe('4uLU6hMCjMI75M1A2tKUQC');
    expect(extractSpotifyTrackId('https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC?si=abc')).toBe('4uLU6hMCjMI75M1A2tKUQC');
    expect(extractSpotifyTrackId('spotify:track:4uLU6hMCjMI75M1A2tKUQC')).toBe('4uLU6hMCjMI75M1A2tKUQC');
    expect(extractSpotifyTrackId('https://open.spotify.com/album/abc')).toBeUndefined();
    expect(extractSpotifyTrackId('https://example.com/track/4uLU6hMCjMI75M1A2tKUQC')).toBeUndefined();
  });
});

describe('Seleção de item do Cobalt', () => {
  test('escolhe vídeo quando há picker com foto e vídeo', () => {
    const picker = [
      { type: 'photo' as const, url: 'https://example.com/a.jpg' },
      { type: 'video' as const, url: 'https://example.com/b.mp4' }
    ];
    expect(cobaltService.pickItem(picker, 'video')?.url).toBe('https://example.com/b.mp4');
    expect(cobaltService.pickItem(picker, 'photo')?.url).toBe('https://example.com/a.jpg');
    // Sem gif no picker, o fallback é o vídeo (melhor substituto).
    expect(cobaltService.pickItem(picker, 'gif')?.url).toBe('https://example.com/b.mp4');
    expect(cobaltService.pickItem([], 'photo')).toBeUndefined();
  });
});

describe('Rotas dos novos extratores (serviços mockados)', () => {
  test('CapCut responde DownloadResponseDTO com /storage/', async () => {
    capCutService.resolveTemplate = async () => ({
      mediaType: 'video',
      directUrl: 'https://v16-capcut.capcutcdn-us.com/x.mp4',
      suggestedExt: 'mp4',
      metadata: { title: 'Template', duration: 0, author: 'CapCut' }
    });
    storageService.registerRemote = async () => ({
      filename: 'capcut-test.mp4',
      path: '/tmp/capcut-test.mp4',
      extension: 'mp4',
      mediaType: 'video'
    });

    const req = new Request('http://localhost:3000/api/download/capcut?url=https://www.capcut.com/template-detail/7558294474535750973', {
      headers: { 'x-apikey': apiKey }
    });
    const res = await downloadCapCutRoute(req, new URL(req.url));
    expect(res.status).toBe(200);
    const body = await res.json() as { success: boolean; downloadUrl: string; mediaType: string };
    expect(body.success).toBe(true);
    expect(body.mediaType).toBe('video');
    expect(body.downloadUrl).toMatch(/^http:\/\/localhost:3000\/storage\/capcut-test\.mp4\?exp=\d+&sig=[a-f0-9]{64}$/);
  });

  test('Spotify responde DownloadResponseDTO com /storage/', async () => {
    spotifyService.downloadTrack = async () => ({
      stored: { filename: 'spotify-test.mp3', path: '/tmp/spotify-test.mp3', extension: 'mp3', mediaType: 'audio' },
      metadata: { title: 'Never Gonna Give You Up', duration: 213, author: 'Rick Astley' }
    });
    const req = new Request('http://localhost:3000/api/download/spotify?url=https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC', {
      headers: { 'x-apikey': apiKey }
    });
    const res = await downloadSpotifyRoute(req, new URL(req.url));
    expect(res.status).toBe(200);
    const body = await res.json() as { success: boolean; downloadUrl: string; mediaType: string };
    expect(body.success).toBe(true);
    expect(body.mediaType).toBe('audio');
    expect(body.downloadUrl).toMatch(/^http:\/\/localhost:3000\/storage\/spotify-test\.mp3\?exp=\d+&sig=[a-f0-9]{64}$/);
  });
});
describe('Correspondência de faixa do Spotify', () => {
  test('prefere o áudio oficial com duração da faixa ao clipe mais longo', () => {
    const ranked = rankSpotifyCandidates([
      { videoId: 'clipe', title: 'Ed Sheeran - Shape of You (Official Music Video)', duration: 264, channel: 'Ed Sheeran' },
      { videoId: 'audio', title: 'Ed Sheeran - Shape of You (Official Audio)', duration: 234, channel: 'Ed Sheeran' },
      { videoId: 'cover', title: 'Shape of You (Cover)', duration: 233, channel: 'Outro' }
    ], { title: 'Shape of You', artist: 'Ed Sheeran', duration: 233 });
    expect(ranked.map(candidate => candidate.videoId)).toEqual(['audio', 'cover']);
  });

  test('descarta candidatos com duração muito diferente da faixa', () => {
    const ranked = rankSpotifyCandidates([
      { videoId: 'longo', title: 'Shape of You (Official Audio)', duration: 400, channel: 'Ed Sheeran' }
    ], { title: 'Shape of You', artist: 'Ed Sheeran', duration: 233 });
    expect(ranked).toEqual([]);
  });
});

describe('Formato de vídeo com som', () => {
  test('prefere o formato progressivo com áudio ao maior formato mudo', () => {
    const picked = pickFormat({
      formats: [
        { format_id: '137', ext: 'mp4', height: 1080, vcodec: 'avc1', acodec: 'none', protocol: 'https', url: 'https://example.com/mudo.mp4' },
        { format_id: '18', ext: 'mp4', height: 360, vcodec: 'avc1', acodec: 'mp4a', protocol: 'https', url: 'https://example.com/com-som.mp4' }
      ]
    }, 'video');
    expect(picked?.url).toBe('https://example.com/com-som.mp4');
    expect(picked?.hasAudio).toBe(true);
  });
});

describe('Spotify por nome da música', () => {
  test('aceita name sem url e responde com /storage/', async () => {
    let receivedName = '';
    spotifyService.downloadByName = async (name: string) => {
      receivedName = name;
      return {
        stored: { filename: 'spotify-nome.mp3', path: '/tmp/spotify-nome.mp3', extension: 'mp3', mediaType: 'audio' as const },
        metadata: { title: 'Shape of You', duration: 233, author: 'Ed Sheeran' }
      };
    };
    const req = new Request('http://localhost:3000/api/download/spotify?name=shape%20of%20you', {
      headers: { 'x-apikey': apiKey }
    });
    const res = await downloadSpotifyRoute(req, new URL(req.url));
    expect(res.status).toBe(200);
    expect(receivedName).toBe('shape of you');
    const body = await res.json() as { downloadUrl: string };
    expect(body.downloadUrl).toMatch(/^http:\/\/localhost:3000\/storage\/spotify-nome\.mp3\?exp=\d+&sig=[a-f0-9]{64}$/);
  });
});
