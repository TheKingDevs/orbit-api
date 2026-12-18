import { describe, expect, test } from 'bun:test';
import { OriginCircuit } from '@utils/originCircuit.util';
import { isDegenerateTranscript, trimSilence } from '@utils/transcriptionQuality.util';
import { parseFacebookPublicPage } from '@utils/facebookPublic.util';
import { handleRouteError } from '@middlewares/errorHandler';
import { WarningError, InvalidParameterError } from '@errors/index';
import { publicWelcomeRoute } from '@routes/public/welcome';
import { normalizeYoutubeSearch } from '@services/devworldbr.service';
import { storageService } from '@services/storage.service';
import { cleanMetadata } from '@utils/metadata.util';
import { SPOTIFY_CANDIDATE_CAP_MS, SPOTIFY_DEADLINE_MS } from '@services/spotify.service';
import { PROFILE_TIMING } from '@services/textAi.service';
import { jobQueue } from '@services/jobQueue.service';
import { runWithCacheHitTracking, markCacheHit } from '@utils/cacheHit.util';

describe('auditoria hospedada 2026-12-18', () => {
  test('disjuntor abre após recusas seguidas e prova depois da janela', () => {
    const circuit = new OriginCircuit(2, 60_000);
    const now = Date.now();
    expect(circuit.allow(now)).toBe(true);
    circuit.recordFailure(now);
    expect(circuit.allow(now)).toBe(true);
    circuit.recordFailure(now);
    expect(circuit.allow(now + 1_000)).toBe(false);
    expect(circuit.allow(now + 61_000)).toBe(true);
    // Só uma prova por vez.
    expect(circuit.allow(now + 61_000)).toBe(false);
    circuit.recordSuccess();
    expect(circuit.allow(now + 61_000)).toBe(true);
  });

  test('orçamentos síncronos curtos: spotify, texto e trabalho de download', () => {
    expect(SPOTIFY_DEADLINE_MS).toBeLessThanOrEqual(40_000);
    expect(SPOTIFY_CANDIDATE_CAP_MS).toBeLessThanOrEqual(20_000);
    // Equilibrado gera mais texto no modelo mais lento: 15s fazia o
    // perfil falhar sempre, mesmo com as fontes respondendo.
    expect(PROFILE_TIMING.equilibrado.deadlineMs).toBeLessThanOrEqual(20_000);
    expect(PROFILE_TIMING.resumo.deadlineMs).toBeLessThanOrEqual(13_000);
    expect(jobQueue.getConfig('download').timeoutMs).toBeLessThanOrEqual(90_000);
  });

  test('transcrição em loop é degenerada; fala normal não', () => {
    const loop = Array.from({ length: 30 }, () => 'obrigado por assistir').join(' ');
    expect(isDegenerateTranscript(loop)).toBe(true);
    expect(isDegenerateTranscript('a a a a a a a a a a')).toBe(true);
    const normal = 'Hoje vamos falar sobre o projeto novo. Ele traz downloads mais '
      + 'rápidos, busca melhorada e uma página de novidades atualizada para todos.';
    expect(isDegenerateTranscript(normal)).toBe(false);
    expect(isDegenerateTranscript('Olá, tudo bem?')).toBe(false);
  });

  test('corte de silêncio remove as pontas', () => {
    const samples = new Float32Array(16_000 * 3);
    samples.fill(0.5, 16_000, 32_000);
    const trimmed = trimSilence(samples, 16_000);
    expect(trimmed.length).toBeLessThan(samples.length);
    expect(trimmed.length).toBeGreaterThan(16_000);
  });

  test('página pública do Facebook: foto e vídeo reconhecidos', () => {
    const photo = parseFacebookPublicPage(
      '<meta property="og:image" content="https://scontent.xx.fbcdn.net/foto.jpg?a=1&amp;b=2">'
      + '<meta property="og:title" content="Foto da viagem">'
    );
    expect(photo.imageUrl).toBe('https://scontent.xx.fbcdn.net/foto.jpg?a=1&b=2');
    expect(photo.videoUrl).toBeUndefined();
    expect(photo.title).toBe('Foto da viagem');

    const video = parseFacebookPublicPage(
      '<meta property="og:image" content="https://scontent.xx.fbcdn.net/capa.jpg">'
      + '<meta property="og:video" content="https://video.xx.fbcdn.net/video.mp4">'
    );
    expect(video.videoUrl).toBe('https://video.xx.fbcdn.net/video.mp4');
    // Capa sem fluxo, mas og:type de vídeo: não é foto.
    const coverOnly = parseFacebookPublicPage(
      '<meta property="og:type" content="video.other">'
      + '<meta property="og:image" content="https://scontent.xx.fbcdn.net/capa.jpg">'
    );
    expect(coverOnly.isVideo).toBe(true);
  });

  test('erro não expõe nome de classe interna', async () => {
    const res = handleRouteError(new WarningError('Não foi possível obter este áudio agora.', 502), '/api/download/play_audio');
    const body = await res.json() as Record<string, unknown>;
    expect(body.success).toBe(false);
    expect(body.errorType).toBeUndefined();
    expect(String(body.message)).toContain('áudio');

    const invalid = handleRouteError(new InvalidParameterError('Informe o nome.'), '/api/download/play_audio');
    const invalidBody = await invalid.json() as Record<string, unknown>;
    expect(invalidBody.errorType).toBeUndefined();
  });

  test('catálogo inicial completo: busca, facebook, soundcloud e attp', async () => {
    const body = await (await publicWelcomeRoute()).json() as any;
    expect(body.endpoints.youtube_search).toContain('/api/search/youtube');
    expect(body.endpoints.youtube_search_v2).toContain('/api/search/youtube/v2');
    expect(body.endpoints.facebook).toContain('/api/download/facebook');
    expect(body.endpoints.soundcloud).toContain('/api/download/soundcloud');
    expect(body.endpoints.sticker_attp).toContain('/api/sticker/attp');
  });

  test('busca v1/v2 com success e campos no idioma da versão', () => {
    const raw = { resultados: [{ id: 'abc123', titulo: 'Música', duracao: '3:20', segundos: 200 }] };
    const v1 = normalizeYoutubeSearch(raw, 'musica', 'pt') as any;
    expect(v1.success).toBe(true);
    expect(v1.data[0].titulo).toBe('Música');
    const v2 = normalizeYoutubeSearch(raw, 'musica', 'en') as any;
    expect(v2.success).toBe(true);
    expect(v2.data[0].title).toBe('Música');
    expect(v2.data[0].seconds).toBe(200);
  });

  test('metadados sempre com os quatro campos', () => {
    expect(cleanMetadata(undefined)).toEqual({
      title: null, duration: null, author: null, thumbnail: null
    });
    expect(cleanMetadata({ title: 'Receita', duration: 42.4, author: 'maria' })).toEqual({
      title: 'Receita', duration: 42, author: 'maria', thumbnail: null
    });
  });

  test('link assinado de imagem valida e expira', () => {
    const filename = `${'a'.repeat(32)}.jpg`;
    const url = new URL(storageService.signedUrl('https://exemplo.com', filename));
    expect(storageService.verifySigned(filename, url.searchParams.get('exp'), url.searchParams.get('sig'))).toBe(true);
    expect(storageService.verifySigned(filename, url.searchParams.get('exp'), 'assinatura-errada')).toBe(false);
    expect(storageService.verifySigned(filename, String(Date.now() - 1_000), url.searchParams.get('sig'))).toBe(false);
  });

  test('hit de cache é rastreado por requisição', async () => {
    const hit = await runWithCacheHitTracking(async () => { markCacheHit(); return 1; });
    expect(hit.cacheHit).toBe(true);
    const miss = await runWithCacheHitTracking(async () => 2);
    expect(miss.cacheHit).toBe(false);
  });
});
