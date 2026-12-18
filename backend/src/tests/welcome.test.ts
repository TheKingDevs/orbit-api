import { describe, expect, test } from 'bun:test';
import { publicWelcomeRoute } from '@routes/public/welcome';

describe('publicWelcomeRoute', () => {
  test('anuncia o endpoint único de trabalhos completo', async () => {
    const res = await publicWelcomeRoute();
    expect(res.status).toBe(200);
    const data = (await res.json()) as { endpoints: Record<string, string> };
    const endpoints = data.endpoints;

    expect(endpoints.image_generate).toContain('POST /api/ai/image ');
    expect(endpoints.jobs_create).toContain('POST /api/jobs');
    expect(endpoints.jobs_create).toContain('202');
    expect(endpoints.jobs_create).toContain('type: "image"');
    expect(endpoints.jobs_create).toContain('type: "download"');
    for (const platform of ['spotify', 'soundcloud', 'play_audio', 'play_video', 'ytdl_audio', 'ytdl_video', 'instagram', 'pinterest', 'facebook', 'tiktok_video', 'threads', 'twitter', 'capcut', 'google-drive']) {
      expect(endpoints.jobs_create).toContain(platform);
    }
    expect(endpoints.jobs_list).toContain('GET /api/jobs');
    expect(endpoints.jobs_status).toContain('GET /api/jobs/:id');
    expect(endpoints.jobs_cancel).toContain('DELETE /api/jobs/:id');

    // Nenhum anúncio das rotas antigas por recurso.
    const announced = Object.values(endpoints).join('\n');
    expect(announced).not.toContain('/api/ai/image/jobs');
    expect(announced).not.toContain('/api/download/jobs');
    expect(endpoints.image_job_create).toBeUndefined();
    expect(endpoints.download_job_create).toBeUndefined();
  });

  test('expõe o marcador público de comportamento ao lado da versão', async () => {
    const res = await publicWelcomeRoute();
    const data = (await res.json()) as { version: string; behavior_version: number };
    expect(typeof data.version).toBe('string');
    expect(data.version.length).toBeGreaterThan(0);
    // Inteiro que só cresce a cada mudança de comportamento
    // relevante: é ele que prova de fora qual comportamento a
    // versão servida já traz, sem expor configuração.
    expect(Number.isInteger(data.behavior_version)).toBe(true);
    expect(data.behavior_version).toBeGreaterThanOrEqual(2);
  });

  test('informa que o avatar do cartão é opcional e tem padrão', async () => {
    const res = await publicWelcomeRoute();
    const data = (await res.json()) as { endpoints: Record<string, string> };
    expect(data.endpoints.canvas_welcome).toContain('/api/canvas/welcome?username=');
    expect(data.endpoints.canvas_welcome).toContain('avatarUrl');
    expect(data.endpoints.canvas_welcome).toContain('opcionais');
    expect(data.endpoints.canvas_goodbye).toContain('/api/canvas/goodbye?username=');
    expect(data.endpoints.canvas_goodbye).toContain('opcionais');
  });
});
