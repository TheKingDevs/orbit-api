import { describe, expect, test } from 'bun:test';
import { router } from '@routes/index';
import { userUsageRoute } from '@routes/api/user/usage';
import { JobQueue, hashOwnerKey } from '@services/jobQueue.service';
import { db } from '@utils/db.util';

/**
 * Regressões da auditoria hospedada: /api/ em JSON, uso com chave,
 * prazo máximo de trabalho e cancelamento com estado real.
 */
describe('auditoria: rotas e trabalhos', () => {
  test('GET /api e /api/ respondem JSON, nunca HTML', async () => {
    for (const path of ['/api', '/api/']) {
      const res = await router(new Request(`http://localhost:3000${path}`));
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('application/json');
      const data = (await res.json()) as { status?: string };
      expect(data.status).toBe('online');
    }
  });

  test('usage aceita chave de API e devolve só o próprio uso, sem consumir cota', async () => {
    const user = db.getAllUsers()[0];
    const before = user.dailyRequests;
    const req = new Request('http://localhost:3000/api/user/usage', {
      headers: { 'x-apikey': user.apiKey }
    });
    const res = await userUsageRoute(req, new URL(req.url));
    expect(res.status).toBe(200);
    const data = (await res.json()) as { success: boolean; summary: { email: string } };
    expect(data.success).toBe(true);
    expect(data.summary.email).toBe(user.email);
    expect(db.findById(user.id)?.dailyRequests).toBe(before);
  });

  test('usage sem credencial continua recusando', async () => {
    const req = new Request('http://localhost:3000/api/user/usage');
    await expect(userUsageRoute(req, new URL(req.url))).rejects.toMatchObject({ statusCode: 401 });
  });

  test('trabalho em execução além do prazo vira failed na consulta', async () => {
    const queue = new JobQueue({
      download: { concurrency: 1, maxQueue: 5, maxActivePerOwner: 5, timeoutMs: 60, resultTtlMs: 60_000 }
    });
    try {
      const owner = hashOwnerKey('audit-deadline');
      const view = queue.submit('download', owner, () => new Promise(() => undefined));
      expect(view.status).toBe('running');
      expect(view.queuePosition).toBeNull();
      await new Promise(resolve => setTimeout(resolve, 130));
      const after = queue.get(view.id, owner);
      expect(after?.status).toBe('failed');
      expect(after?.error?.status).toBe(504);
      expect(after?.queuePosition).toBeNull();
    } finally {
      queue.resetForTests();
      queue.stopSweepForTests();
    }
  });

  test('erro específico de trabalho não é mascarado por texto genérico', async () => {
    const queue = new JobQueue();
    try {
      const owner = hashOwnerKey('audit-error');
      const { WarningError } = await import('@errors/index');
      const view = queue.submit('download', owner, async () => {
        throw new WarningError('Não foi possível obter o áudio desta faixa.', 502);
      });
      await new Promise(resolve => setTimeout(resolve, 30));
      const after = queue.get(view.id, owner);
      expect(after?.status).toBe('failed');
      expect(after?.error?.message).toBe('Não foi possível obter o áudio desta faixa.');
    } finally {
      queue.resetForTests();
      queue.stopSweepForTests();
    }
  });
});

describe('auditoria: downloads com prazo e codec compatível', () => {
  test('pickFormat prefere H.264 mediano a VP9 maior em MP4', async () => {
    const { pickFormat } = await import('@services/ytdlp.service');
    const picked = pickFormat({
      formats: [
        { ext: 'mp4', width: 1920, height: 1080, vcodec: 'vp09.00.40.08', acodec: 'mp4a.40.2', url: 'https://cdn.example/vp9.mp4' },
        { ext: 'mp4', width: 1280, height: 720, vcodec: 'avc1.64001f', acodec: 'mp4a.40.2', url: 'https://cdn.example/h264.mp4' }
      ]
    }, 'video');
    expect(picked?.url).toBe('https://cdn.example/h264.mp4');
    expect(picked?.hasAudio).toBe(true);
  });

  test('prazo total do Spotify é finito e menor que o teto do trabalho', async () => {
    const { SPOTIFY_DEADLINE_MS } = await import('@services/spotify.service');
    expect(SPOTIFY_DEADLINE_MS).toBeGreaterThan(30_000);
    expect(SPOTIFY_DEADLINE_MS).toBeLessThan(180_000);
  });
});

describe('auditoria: threads, drive e metadados', () => {
  test('Threads escolhe a melhor variante com som, não a primeira', async () => {
    const { normalizeThreadsResponse } = await import('@services/btchDownloader.service');
    const result = normalizeThreadsResponse({
      status: true,
      type: 'video',
      media: [{
        type: 'video',
        url: 'https://cdn.example/400x300-sem-som.mp4',
        variants: [
          { url: 'https://cdn.example/400x300-sem-som.mp4', width: 400, height: 300, has_audio: false },
          { url: 'https://cdn.example/720x1280-com-som.mp4', width: 720, height: 1280, has_audio: true },
          { url: 'https://cdn.example/1080x1920-sem-som.mp4', width: 1080, height: 1920, has_audio: false }
        ]
      }]
    }, 'video');
    expect(result.downloadUrl).toBe('https://cdn.example/720x1280-com-som.mp4');
    expect(result.total).toBe(1);
  });

  test('Threads imagem pedida como vídeo é 422 direto', async () => {
    const { normalizeThreadsResponse } = await import('@services/btchDownloader.service');
    expect(() => normalizeThreadsResponse(
      { status: true, type: 'image', image: 'https://cdn.example/foto.jpg' },
      'video'
    )).toThrow(expect.objectContaining({ statusCode: 422 }));
  });

  test('Drive documento nativo vira exportação real', async () => {
    const { driveNativeExport } = await import('@services/btchDownloader.service');
    expect(driveNativeExport('https://docs.google.com/document/d/ABC123/edit')?.exportUrl)
      .toBe('https://docs.google.com/document/d/ABC123/export?format=pdf');
    expect(driveNativeExport('https://docs.google.com/spreadsheets/d/XYZ789/edit')?.extension).toBe('xlsx');
    expect(driveNativeExport('https://drive.google.com/file/d/ABC123/view')).toBeUndefined();
  });

  test('metadado genérico e duração zero são omitidos, real é mantido', async () => {
    const { cleanMetadata } = await import('@utils/metadata.util');
    expect(cleanMetadata({ title: 'Pinterest Media', duration: 0, author: 'Pinterest' })).toEqual({ title: null, duration: null, author: null, thumbnail: null });
    expect(cleanMetadata({ title: 'CapCut Video', duration: 0, author: 'CapCut' })).toEqual({ title: null, duration: null, author: null, thumbnail: null });
    expect(cleanMetadata({ title: 'Receita de bolo', duration: 42, author: 'maria' }))
      .toEqual({ title: 'Receita de bolo', duration: 42, author: 'maria', thumbnail: null });
  });

  test('CapCut extrai duração e autor reais da página', async () => {
    const { extractCapCutMedia } = await import('@services/capcut.service');
    const media = extractCapCutMedia(
      '<meta property="og:title" content="Template dança">'
      + '{"videoUrl":"https://v16-capcutcdn-us.com/video.mp4","duration":15000,"nickname":"criadora"}'
    );
    expect(media.duration).toBe(15);
    expect(media.author).toBe('criadora');
    expect(media.title).toBe('Template dança');
  });
});

describe('auditoria: attp e transcrição', () => {
  test('ATTP gera GIF animado leve e rápido', async () => {
    const { TtpService } = await import('@services/ttp.service');
    const started = Date.now();
    const gif = await TtpService.generateAttp({
      text: 'Olá auditoria',
      textColor: '#ffffff',
      backgroundColor: '#0f172a',
      position: 'center',
      effect: 'pulse',
      duration: 3,
      fps: 12
    } as never);
    expect(gif.subarray(0, 3).toString()).toBe('GIF');
    // Antes: ~1,1 MB. Fundo estático + paleta menor derrubam o tamanho.
    expect(gif.length).toBeLessThan(400_000);
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

describe('auditoria: busca e imagem', () => {
  test('imagem pedida 512x512 sai 512x512, não 512x448', async () => {
    const { generateImage, resetImageGenerationPacing, clearImageGenerationCache } =
      await import('@services/imageGeneration.service');
    const originalFetch = globalThis.fetch;
    const originalInterval = process.env.IMAGE_GEN_MIN_INTERVAL_MS;
    process.env.IMAGE_GEN_MIN_INTERVAL_MS = '0';
    resetImageGenerationPacing();
    clearImageGenerationCache();
    try {
      // Origem devolve 512x512 mesmo pedindo a faixa a mais: o corte
      // da marca + ajuste final entregam a dimensão pedida exata.
      const proc = Bun.spawn(
        ['ffmpeg', '-y', '-nostdin', '-hide_banner', '-loglevel', 'error',
          '-f', 'lavfi', '-i', 'color=c=0x3366CC:s=512x512:d=1', '-frames:v', '1',
          '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1'],
        { stdout: 'pipe', stderr: 'ignore' }
      );
      const bytes = Buffer.from(await new Response(proc.stdout).arrayBuffer());
      await proc.exited;
      let requestedUrl = '';
      globalThis.fetch = (async (url: string | URL) => {
        requestedUrl = String(url);
        return new Response(bytes, { headers: { 'content-type': 'image/jpeg' } });
      }) as typeof fetch;
      const result = await generateImage(
        { prompt: 'quadrado de teste', model: 'flux', width: 512, height: 512, seed: 777 },
        { baseUrl: 'http://localhost:3000' }
      );
      expect(requestedUrl).toContain('height=576');
      expect(result.width).toBe(512);
      expect(result.height).toBe(512);
      const filename = result.imageUrl.split('/storage/')[1];
      const { unlinkSync } = await import('fs');
      const { join } = await import('path');
      try { unlinkSync(join(process.cwd(), 'storage', filename)); } catch { /* limpeza */ }
    } finally {
      globalThis.fetch = originalFetch;
      if (originalInterval === undefined) delete process.env.IMAGE_GEN_MIN_INTERVAL_MS;
      else process.env.IMAGE_GEN_MIN_INTERVAL_MS = originalInterval;
      resetImageGenerationPacing();
      clearImageGenerationCache();
    }
  });
});
