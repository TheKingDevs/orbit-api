import { afterAll, describe, expect, test } from 'bun:test';
import { unlinkSync, writeFileSync } from 'fs';
import { join } from 'path';
import { storageRoute } from '@routes/public/storage';
import { storageService } from '@services/storage.service';
import { UnauthorizedError } from '@errors/index';

/**
 * O player do navegador não manda header de autenticação: o link de
 * mídia devolvido pela API precisa abrir direto, por tempo curto e
 * vinculado ao arquivo. Sem assinatura válida, /storage/ continua
 * fechado como sempre.
 */
const created: string[] = [];

function storedFile(extension: string, bytes: number[]): { filename: string; path: string } {
  const filename = `${storageService.createId()}.${extension}`;
  const path = join(storageService.directory, filename);
  writeFileSync(path, Buffer.from(bytes));
  created.push(path);
  return { filename, path };
}

afterAll(() => {
  for (const path of created) {
    try { unlinkSync(path); } catch { /* já removido */ }
  }
});

async function open(url: string, headers: Record<string, string> = {}, method = 'GET'): Promise<Response> {
  const parsed = new URL(url);
  return storageRoute(new Request(parsed, { headers, method }), parsed);
}

describe('link de mídia assinado (preview e download)', () => {
  test('vídeo, áudio, imagem e gif abrem sem header, com o tipo certo', async () => {
    const cases: Array<[string, string]> = [
      ['mp4', 'video/mp4'],
      ['mp3', 'audio/mpeg'],
      ['m4a', 'audio/mp4'],
      ['jpg', 'image/jpeg'],
      ['gif', 'image/gif']
    ];
    for (const [extension, contentType] of cases) {
      const { filename } = storedFile(extension, [1, 2, 3, 4, 5]);
      const res = await open(storageService.signedUrl('https://backend.example', filename));
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe(contentType);
      expect(res.headers.get('content-disposition')).toContain('inline');
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4, 5]));
    }
  });

  test('player busca por partes: Range responde 206 com o trecho exato', async () => {
    const { filename } = storedFile('mp4', [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const url = storageService.signedUrl('https://backend.example', filename);

    const partial = await open(url, { range: 'bytes=2-5' });
    expect(partial.status).toBe(206);
    expect(partial.headers.get('content-range')).toBe('bytes 2-5/10');
    expect(partial.headers.get('accept-ranges')).toBe('bytes');
    expect(new Uint8Array(await partial.arrayBuffer())).toEqual(new Uint8Array([2, 3, 4, 5]));

    const suffix = await open(url, { range: 'bytes=-3' });
    expect(suffix.status).toBe(206);
    expect(new Uint8Array(await suffix.arrayBuffer())).toEqual(new Uint8Array([7, 8, 9]));

    const invalid = await open(url, { range: 'bytes=50-60' });
    expect(invalid.status).toBe(416);
    expect(invalid.headers.get('content-range')).toBe('bytes */10');
  });

  test('download=1 entrega como anexo; sem ele, toca/mostra na página', async () => {
    const { filename } = storedFile('mp3', [9, 9, 9]);
    const url = storageService.signedUrl('https://backend.example', filename);
    const res = await open(`${url}&download=1`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-disposition')).toContain('attachment');
  });

  test('nome amigável do anexo é sanitizado e a extensão é a do arquivo', async () => {
    const { filename } = storedFile('mp3', [9]);
    const url = storageService.signedUrl('https://backend.example', filename);

    const friendly = await open(`${url}&download=1&name=${encodeURIComponent('Minha Música.exe')}`);
    expect(friendly.headers.get('content-disposition')).toContain('filename="Minha Musica.mp3"');
    expect(friendly.headers.get('content-disposition')).toContain("filename*=UTF-8''Minha%20M%C3%BAsica.mp3");

    const hostile = await open(`${url}&download=1&name=${encodeURIComponent('../../etc/passwd"\r\nX-Injected: 1')}`);
    const disposition = hostile.headers.get('content-disposition') ?? '';
    expect(disposition).not.toContain('..');
    expect(disposition).not.toContain('/');
    expect(disposition).not.toContain('"X-Injected');
    expect(hostile.headers.get('x-injected')).toBeNull();
    expect(hostile.headers.get('content-type')).toBe('audio/mpeg');
  });

  test('sem assinatura continua fechado, mesmo sabendo o nome do arquivo', async () => {
    const { filename } = storedFile('mp4', [1]);
    await expect(open(`https://backend.example/storage/${filename}`))
      .rejects.toBeInstanceOf(UnauthorizedError);
  });

  test('assinatura expirada é recusada', async () => {
    const { filename } = storedFile('mp4', [1]);
    const expired = storageService.signedUrl('https://backend.example', filename, -10 * 60 * 1000);
    await expect(open(expired)).rejects.toBeInstanceOf(UnauthorizedError);
  });

  test('assinatura adulterada é recusada', async () => {
    const { filename } = storedFile('mp4', [1]);
    const url = new URL(storageService.signedUrl('https://backend.example', filename));
    const sig = url.searchParams.get('sig')!;
    url.searchParams.set('sig', (sig.startsWith('a') ? 'b' : 'a') + sig.slice(1));
    await expect(open(url.toString())).rejects.toBeInstanceOf(UnauthorizedError);
  });

  test('validade estendida na mão é recusada', async () => {
    const { filename } = storedFile('mp4', [1]);
    const url = new URL(storageService.signedUrl('https://backend.example', filename));
    url.searchParams.set('exp', String(Date.now() + 24 * 60 * 60 * 1000));
    await expect(open(url.toString())).rejects.toBeInstanceOf(UnauthorizedError);
  });

  test('assinatura de outro arquivo não abre este (vínculo com o dono do link)', async () => {
    const mine = storedFile('mp4', [1]);
    const other = storedFile('mp4', [2]);
    const otherUrl = new URL(storageService.signedUrl('https://backend.example', other.filename));
    const forged = `https://backend.example/storage/${mine.filename}?exp=${otherUrl.searchParams.get('exp')}&sig=${otherUrl.searchParams.get('sig')}`;
    await expect(open(forged)).rejects.toBeInstanceOf(UnauthorizedError);
  });

  test('HEAD assinado responde os cabeçalhos sem corpo', async () => {
    const { filename } = storedFile('jpg', [1, 2, 3]);
    const res = await open(storageService.signedUrl('https://backend.example', filename), {}, 'HEAD');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-length')).toBe('3');
    expect(await res.text()).toBe('');
  });
});
