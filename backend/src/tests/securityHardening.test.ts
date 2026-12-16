import { describe, expect, test } from 'bun:test';
import { readJsonWithLimit } from '@utils/responseLimit.util';
import { childProcessEnv } from '@utils/subprocess.util';
import { handleRouteError } from '@middlewares/errorHandler';
import { DangerError } from '@errors/DangerError';
import { JobQueue } from '@services/jobQueue.service';
import { isValidMirrorHost } from '@services/invidious.service';
import { capStreamBytes } from '@routes/public/storage';

describe('segurança: respostas externas com teto', () => {
  test('JSON maior que o teto é recusado', async () => {
    const big = new Response(JSON.stringify({ data: 'x'.repeat(4096) }));
    await expect(readJsonWithLimit(big, 1024)).rejects.toThrow();
  });

  test('JSON inválido vira null e válido passa', async () => {
    expect(await readJsonWithLimit(new Response('não-json'), 1024)).toBeNull();
    expect(await readJsonWithLimit(new Response('{"ok":true}'), 1024)).toEqual({ ok: true });
  });
});

describe('segurança: ambiente de processo filho', () => {
  test('não herda segredos do processo principal', () => {
    process.env.ORBIT_TEST_SECRET = 'não-deve-vazar';
    try {
      const env = childProcessEnv({ EXTRA: 'ok' });
      expect(env.ORBIT_TEST_SECRET).toBeUndefined();
      expect(env.EXTRA).toBe('ok');
      expect(env.PATH).toBe(process.env.PATH);
    } finally {
      delete process.env.ORBIT_TEST_SECRET;
    }
  });
});

describe('segurança: mensagens de erro', () => {
  test('mensagem legítima de autenticação não é escondida', async () => {
    const response = handleRouteError(
      new DangerError('API Key ausente ou inválida. Envie sua chave no cabeçalho x-apikey.', 401),
      '/api/user/balance'
    );
    const body = (await response.json()) as { message: string };
    expect(body.message).toContain('API Key ausente');
  });

  test('detalhes com caminho interno são sanitizados', async () => {
    const error = new DangerError('Falha ao processar o arquivo.', 422, [
      { field: 'file', message: 'erro em /home/app/storage/segredo.mp4 via ffmpeg' }
    ]);
    const response = handleRouteError(error, '/api/teste');
    const text = await response.text();
    expect(text).not.toContain('/home/app');
    expect(text).not.toContain('ffmpeg');
  });
});

describe('segurança: host de espelho externo', () => {
  test('aceita só nome DNS simples', () => {
    expect(isValidMirrorHost('espelho.example.com')).toBe(true);
    expect(isValidMirrorHost('usuario@interno')).toBe(false);
    expect(isValidMirrorHost('interno.local:8080')).toBe(false);
    expect(isValidMirrorHost('example.com/caminho')).toBe(false);
    expect(isValidMirrorHost('localhost')).toBe(false);
    expect(isValidMirrorHost(42)).toBe(false);
  });
});

describe('segurança: teto de bytes na entrega de mídia', () => {
  test('fluxo é cortado ao passar do teto', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(600));
        controller.enqueue(new Uint8Array(600));
        controller.close();
      }
    });
    await expect(new Response(capStreamBytes(body, 1024)).arrayBuffer()).rejects.toThrow();
  });

  test('fluxo dentro do teto passa inteiro', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(512));
        controller.close();
      }
    });
    const bytes = await new Response(capStreamBytes(body, 1024)).arrayBuffer();
    expect(bytes.byteLength).toBe(512);
  });
});

describe('segurança: concorrência de trabalhos', () => {
  test('cancelar não libera o slot enquanto o executor ainda roda', async () => {
    const queue = new JobQueue({
      'image-generation': { concurrency: 1, maxActivePerOwner: 5, maxQueued: 5 }
    });
    let releaseFirst: () => void = () => undefined;
    let secondStarted = false;
    const first = queue.submit('image-generation', 'dono-a', async () => {
      await new Promise<void>(resolve => { releaseFirst = resolve; });
      return { ok: true };
    });
    queue.submit('image-generation', 'dono-b', async () => {
      secondStarted = true;
      return { ok: true };
    });
    const cancelled = queue.cancel(first.id, 'dono-a');
    expect(cancelled?.status).toBe('cancelled');
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(secondStarted).toBe(false);
    releaseFirst();
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(secondStarted).toBe(true);
  });
});
