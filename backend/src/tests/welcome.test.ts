import { describe, expect, test } from 'bun:test';
import { publicWelcomeRoute } from '@routes/public/welcome';

describe('publicWelcomeRoute', () => {
  test('anuncia os trabalhos de imagem e de download completos', async () => {
    const res = await publicWelcomeRoute();
    expect(res.status).toBe(200);
    const data = (await res.json()) as { endpoints: Record<string, string> };
    const endpoints = data.endpoints;

    expect(endpoints.image_generate).toContain('POST /api/ai/image ');
    expect(endpoints.image_job_create).toContain('POST /api/ai/image/jobs');
    expect(endpoints.image_job_create).toContain('202');
    expect(endpoints.image_job_status).toContain('GET /api/ai/image/jobs/:id');
    expect(endpoints.image_job_cancel).toContain('DELETE /api/ai/image/jobs/:id');

    expect(endpoints.download_job_create).toContain('POST /api/download/jobs');
    expect(endpoints.download_job_create).toContain('202');
    for (const platform of ['spotify', 'soundcloud', 'play_audio', 'play_video', 'ytdl_audio', 'ytdl_video']) {
      expect(endpoints.download_job_create).toContain(platform);
    }
    expect(endpoints.download_job_status).toContain('GET /api/download/jobs/:id');
    expect(endpoints.download_job_cancel).toContain('DELETE /api/download/jobs/:id');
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
