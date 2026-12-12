import { afterEach, describe, expect, test } from 'bun:test';
import { DangerError } from '@errors/index';
import { DownloaderService, clearResolvedDownloadCache } from '@services/downloader.service';
import { devWorldBRService } from '@services/devworldbr.service';
import { resolvePublicBaseUrl } from '@utils/publicBaseUrl.util';
import { youtubeService } from '@services/youtube.service';

const originalPublicBaseUrl = process.env.PUBLIC_BASE_URL;
const originalFrontendUrl = process.env.FRONTEND_URL;
const originalBackendUrl = process.env.BACKEND_URL;
const originalYtSearch = devWorldBRService.ytSearch;
const originalYoutubeSearch = youtubeService.search;

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

afterEach(() => {
  restoreEnv('PUBLIC_BASE_URL', originalPublicBaseUrl);
  restoreEnv('FRONTEND_URL', originalFrontendUrl);
  restoreEnv('BACKEND_URL', originalBackendUrl);
  devWorldBRService.ytSearch = originalYtSearch;
  youtubeService.search = originalYoutubeSearch;
});

describe('origem pública dos links de storage', () => {
  test('prioriza BACKEND_URL (caminho direto do backend)', () => {
    process.env.BACKEND_URL = 'https://orbit-api-7z21.onrender.com/';
    process.env.PUBLIC_BASE_URL = 'https://0rbit-api.vercel.app/';
    process.env.FRONTEND_URL = 'https://0rbit-api.vercel.app';

    const req = new Request('https://0rbit-api.vercel.app/api/download/ytdl_audio');
    const base = resolvePublicBaseUrl(req, new URL('https://orbit-api-7z21.onrender.com/api/download/ytdl_audio'));

    expect(base).toBe('https://orbit-api-7z21.onrender.com');
    delete process.env.BACKEND_URL;
  });

  test('PUBLIC_BASE_URL igual ao domínio do site não monta link de download', () => {
    delete process.env.BACKEND_URL;
    process.env.PUBLIC_BASE_URL = 'https://0rbit-api.vercel.app';
    process.env.FRONTEND_URL = 'https://0rbit-api.vercel.app';

    const req = new Request('https://orbit-api-7z21.onrender.com/api/download/ytdl_audio', {
      headers: { 'x-forwarded-host': '0rbit-api.vercel.app', 'x-forwarded-proto': 'https' }
    });
    const base = resolvePublicBaseUrl(req, new URL(req.url));

    expect(base).toBe('https://orbit-api-7z21.onrender.com');
  });

  test('PUBLIC_BASE_URL diferente do site continua valendo', () => {
    delete process.env.BACKEND_URL;
    process.env.PUBLIC_BASE_URL = 'https://api.exemplo.com';
    process.env.FRONTEND_URL = 'https://0rbit-api.vercel.app';

    const req = new Request('http://localhost:3000/api/download/ytdl_audio');
    expect(resolvePublicBaseUrl(req, new URL(req.url))).toBe('https://api.exemplo.com');
  });

  test('mantém a origem local quando não há configuração', () => {
    delete process.env.BACKEND_URL;
    delete process.env.PUBLIC_BASE_URL;
    delete process.env.FRONTEND_URL;

    const req = new Request('http://localhost:3000/api/download/ytdl_audio');
    const base = resolvePublicBaseUrl(req, new URL(req.url));

    expect(base).toBe('http://localhost:3000');
  });
});

describe('status de erros do provedor', () => {
  test('processDownload preserva o status 504 do provedor', async () => {
    // O cache de downloads não pode mascarar o erro: garante que a
    // chamada alcance o serviço e propague o status real.
    clearResolvedDownloadCache();
    // Busca interna primeiro, provedor como alternativa: os dois falham
    // e o status real do provedor é preservado.
    youtubeService.search = async () => {
      throw new Error('busca interna indisponível');
    };
    devWorldBRService.ytSearch = async () => {
      throw new DangerError('O serviço externo excedeu o tempo limite.', 504);
    };

    const service = new DownloaderService();
    const promise = service.processDownload(
      {
        url: 'https://www.youtube.com/watch?v=test',
        name: 'video de teste',
        platform: 'youtube',
        type: 'video'
      },
      { baseUrl: 'https://0rbit-api.vercel.app' }
    );

    await expect(promise).rejects.toMatchObject({ statusCode: 504 });
  });
});
