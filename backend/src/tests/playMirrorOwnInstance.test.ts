import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cobaltService, isAcceptedResolvedUrl } from '@services/cobalt.service';
import {
  clearMirrorCaches,
  invidiousService,
  parseMirrorInstances,
  pickMirrorStreams
} from '@services/invidious.service';
import { YOUTUBE_PLAYER_CLIENTS } from '@services/ytdlp.service';

const originalFetch = globalThis.fetch;
const originalCobaltUrl = process.env.COBALT_API_URL;
const originalCobaltKey = process.env.COBALT_API_KEY;

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalCobaltUrl === undefined) delete process.env.COBALT_API_URL;
  else process.env.COBALT_API_URL = originalCobaltUrl;
  if (originalCobaltKey === undefined) delete process.env.COBALT_API_KEY;
  else process.env.COBALT_API_KEY = originalCobaltKey;
  clearMirrorCaches();
});

describe('play: espelho público que entrega de verdade', () => {
  test('descoberta não exclui o único espelho com API ligada marcado como fora', () => {
    // Formato real da lista pública: um só com api=true, monitor
    // marcando fora; os demais com a API desligada. Excluir o
    // marcado deixava zero espelhos e o play morria na alternativa.
    const hosts = parseMirrorInstances([
      ['inv.exemplo.net', { api: false, type: 'https', monitor: { down: false, uptime: 100 } }],
      ['yt.exemplo.com', { api: true, type: 'https', monitor: { down: true, uptime: 99.7 } }],
      ['outro.exemplo.com', { api: true, type: 'https', monitor: { down: false, uptime: 95 } }],
      ['http.exemplo.com', { api: true, type: 'http', monitor: { down: false, uptime: 100 } }],
      ['mau host/exemplo', { api: true, type: 'https', monitor: { down: false, uptime: 100 } }],
      ['sem-monitor.exemplo.com', { api: true, type: 'https', monitor: null }]
    ]);
    expect(hosts).toEqual([
      'outro.exemplo.com',
      'sem-monitor.exemplo.com',
      'yt.exemplo.com'
    ]);
    expect(parseMirrorInstances(null)).toEqual([]);
    expect(parseMirrorInstances('lixo')).toEqual([]);
  });

  test('fluxos respeitam o teto de qualidade e cobrem 1080', () => {
    const data = {
      title: 'Música',
      author: 'Autor',
      lengthSeconds: '263',
      adaptiveFormats: [137, 136, 135, 134, 140, 251].map(itag => ({
        itag,
        url: `https://espelho.exemplo.com/videoplayback?itag=${itag}`
      })),
      formatStreams: [{ itag: 22, url: 'https://espelho.exemplo.com/videoplayback?itag=22' }]
    };
    expect(pickMirrorStreams(data, 'abcdefghijk')?.videoUrl).toContain('itag=137');
    expect(pickMirrorStreams(data, 'abcdefghijk', { maxHeight: 720 })?.videoUrl).toContain('itag=136');
    expect(pickMirrorStreams(data, 'abcdefghijk', { maxHeight: 360 })?.videoUrl).toContain('itag=134');
    const audio = pickMirrorStreams(data, 'abcdefghijk', { audioOnly: true });
    expect(audio?.audioUrl).toContain('itag=140');
    expect(audio?.duration).toBe(263);
  });

  test('progressivo combinado é reserva; sem fluxo utilizável é null', () => {
    const combinedOnly = {
      title: 'Vídeo',
      lengthSeconds: 60,
      adaptiveFormats: [],
      formatStreams: [
        { itag: 22, url: 'https://espelho.exemplo.com/videoplayback?itag=22' },
        { itag: 18, url: 'https://espelho.exemplo.com/videoplayback?itag=18' }
      ]
    };
    expect(pickMirrorStreams(combinedOnly, 'abcdefghijk')?.combinedUrl).toContain('itag=22');
    expect(pickMirrorStreams(combinedOnly, 'abcdefghijk', { maxHeight: 360 })?.combinedUrl).toContain('itag=18');
    expect(pickMirrorStreams({ adaptiveFormats: [], formatStreams: [] }, 'abcdefghijk')).toBeNull();
    expect(pickMirrorStreams(null, 'abcdefghijk')).toBeNull();
  });

  test('consulta ao espelho pede fluxo proxificado (local=true) e cacheia', async () => {
    const seen: string[] = [];
    globalThis.fetch = (async (input: any) => {
      const url = String(input);
      seen.push(url);
      if (url.includes('instances.json')) {
        return Response.json([
          ['yt.exemplo.com', { api: true, type: 'https', monitor: { down: true, uptime: 99 } }]
        ]);
      }
      return Response.json({
        title: 'Música',
        author: 'Autor',
        lengthSeconds: 200,
        adaptiveFormats: [136, 140].map(itag => ({
          itag,
          url: `https://yt.exemplo.com/videoplayback?itag=${itag}`
        })),
        formatStreams: []
      });
    }) as typeof fetch;

    const streams = await invidiousService.getStreams('abcdefghijk', undefined, { maxHeight: 720 });
    expect(streams.videoUrl).toContain('itag=136');
    expect(seen.some(url => url.includes('/api/v1/videos/abcdefghijk?local=true'))).toBe(true);

    const callsAfterFirst = seen.length;
    await invidiousService.getStreams('abcdefghijk', undefined, { maxHeight: 720 });
    expect(seen.length).toBe(callsAfterFirst);
  });

  test('terceiro cliente de extração entra na corrida do play', () => {
    expect([...YOUTUBE_PLAYER_CLIENTS]).toEqual(['default', 'android_vr', 'tv_embedded']);
  });
});

describe('play: instância própria pronta para ligar com autenticação', () => {
  test('túnel HTTP só na mesma origem configurada; HTTPS sempre; resto nunca', () => {
    process.env.COBALT_API_URL = 'http://orbit-cobalt:10000';
    expect(isAcceptedResolvedUrl('http://orbit-cobalt:10000/tunnel?id=1')).toBe(true);
    expect(isAcceptedResolvedUrl('http://outro-host:10000/tunnel?id=1')).toBe(false);
    expect(isAcceptedResolvedUrl('http://orbit-cobalt:9000/tunnel?id=1')).toBe(false);
    expect(isAcceptedResolvedUrl('https://cdn.exemplo.com/video.mp4')).toBe(true);
    expect(isAcceptedResolvedUrl('file:///etc/passwd')).toBe(false);
    expect(isAcceptedResolvedUrl(undefined)).toBe(false);

    delete process.env.COBALT_API_URL;
    expect(isAcceptedResolvedUrl('http://orbit-cobalt:10000/tunnel?id=1')).toBe(false);
  });

  test('configurada sem chave não conta como autenticada', () => {
    process.env.COBALT_API_URL = 'https://orbit-cobalt.onrender.com';
    delete process.env.COBALT_API_KEY;
    expect(cobaltService.isConfigured()).toBe(true);
    expect(cobaltService.isAuthenticated()).toBe(false);
    process.env.COBALT_API_KEY = 'chave-de-teste';
    expect(cobaltService.isAuthenticated()).toBe(true);
  });

  test('bloco da hospedagem: autenticação, porta e URL alinhadas', () => {
    const renderYaml = readFileSync(join(import.meta.dir, '..', '..', 'render.yaml'), 'utf8');
    // Serviço da instância: escuta na porta que o roteador espera.
    expect(renderYaml).toContain('key: API_PORT');
    expect(renderYaml).toContain('value: https://orbit-cobalt.onrender.com/');
    expect(renderYaml).toContain('value: https://orbit-cobalt.onrender.com\n');
    // Autenticação obrigatória com arquivo de chaves secreto.
    expect(renderYaml).toContain('key: API_AUTH_REQUIRED');
    expect(renderYaml).toContain('value: file:///etc/secrets/keys.json');
    expect(renderYaml).toContain('Secret Files');
    // Gerador de sessão na rede privada, porta fixa dele.
    expect(renderYaml).toContain('value: http://orbit-yt-session:8080/');
    expect(renderYaml).toContain('ghcr.io/imputnet/yt-session-generator:webserver');
    // Nada disso liga sozinho: os serviços seguem comentados até o
    // passo do painel, sem custo surpresa no próximo deploy.
    expect(renderYaml).not.toMatch(/^\s+- type: web\n\s+name: orbit-cobalt/m);
  });
});
