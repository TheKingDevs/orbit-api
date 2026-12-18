import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { devWorldBRService } from '@services/devworldbr.service';
import { getTempDir } from '@utils/temp.util';

const originalFetch = globalThis.fetch;
const originalKey = process.env.PROVIDER_API_KEY;

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalKey === undefined) delete process.env.PROVIDER_API_KEY;
  else process.env.PROVIDER_API_KEY = originalKey;
});

describe('play: rota do provedor contratado', () => {
  test('baixa com a chave no cabeçalho e grava os bytes da mídia', async () => {
    process.env.PROVIDER_API_KEY = 'chave-de-teste';
    let seenHeader: string | null = null;
    let seenUrl = '';
    globalThis.fetch = (async (input: any, init?: any) => {
      seenUrl = String(input);
      seenHeader = new Headers(init?.headers).get('dwbr-token-id');
      return new Response(new Uint8Array([1, 2, 3, 4]), {
        headers: { 'content-type': 'audio/mpeg', 'content-length': '4' }
      });
    }) as typeof fetch;

    const filePath = join(getTempDir(), `provider-test-${Date.now()}.mp3`);
    try {
      await devWorldBRService.downloadYoutubeMediaToFile(
        'https://www.youtube.com/watch?v=abcdefghijk',
        'audio',
        filePath,
        { timeoutMs: 5_000, maxBytes: 1024 }
      );
      expect(seenHeader).toBe('chave-de-teste');
      expect(seenUrl).not.toContain('chave-de-teste');
      expect([...readFileSync(filePath)]).toEqual([1, 2, 3, 4]);
    } finally {
      rmSync(filePath, { force: true });
    }
  });

  test('erro em JSON nunca vira arquivo entregue', async () => {
    process.env.PROVIDER_API_KEY = 'chave-de-teste';
    globalThis.fetch = (async () =>
      Response.json({ status: false, code: 'INVALID_API_KEY' }, { status: 401 })) as typeof fetch;

    const filePath = join(getTempDir(), `provider-test-erro-${Date.now()}.mp3`);
    await expect(
      devWorldBRService.downloadYoutubeMediaToFile(
        'https://www.youtube.com/watch?v=abcdefghijk',
        'audio',
        filePath,
        { timeoutMs: 5_000, maxBytes: 1024 }
      )
    ).rejects.toThrow();
    rmSync(filePath, { force: true });
  });

  test('sem chave configurada a rota nem tenta', async () => {
    delete process.env.PROVIDER_API_KEY;
    expect(devWorldBRService.hasProviderKey()).toBe(false);
    await expect(
      devWorldBRService.downloadYoutubeMediaToFile(
        'https://www.youtube.com/watch?v=abcdefghijk',
        'video',
        join(getTempDir(), 'provider-test-sem-chave.mp4'),
        { timeoutMs: 5_000, maxBytes: 1024 }
      )
    ).rejects.toThrow();
  });
});
