import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  devWorldBRService,
  isProviderRouteFailure,
  type ProviderMediaFailure
} from '@services/devworldbr.service';
import { audioAlreadyMp3, videoAlreadyWithinCeiling, type MediaProbe } from '@utils/mediaProbe.util';
import { getTempDir } from '@utils/temp.util';
import { hedgedDownload } from '@utils/async.util';

const originalFetch = globalThis.fetch;
const KEY_NAMES = ['PROVIDER_API_KEY', 'PROVIDER_APIKEY', 'PROVIDER_KEY'] as const;
const originalKeys = Object.fromEntries(KEY_NAMES.map(name => [name, process.env[name]]));

afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const name of KEY_NAMES) {
    if (originalKeys[name] === undefined) delete process.env[name];
    else process.env[name] = originalKeys[name];
  }
});

function clearKeys(): void {
  for (const name of KEY_NAMES) delete process.env[name];
}

async function failureOf(run: Promise<void>): Promise<ProviderMediaFailure> {
  try {
    await run;
  } catch (error) {
    return error as ProviderMediaFailure;
  }
  throw new Error('esperava falha');
}

function download(type: 'audio' | 'video' = 'audio', timeoutMs = 5_000): Promise<void> {
  return devWorldBRService.downloadYoutubeMediaToFile(
    'https://www.youtube.com/watch?v=abcdefghijk',
    type,
    join(getTempDir(), `provider-test-${Date.now()}-${Math.random()}.${type === 'audio' ? 'mp3' : 'mp4'}`),
    { timeoutMs, maxBytes: 1024 }
  );
}

describe('play: rota do provedor contratado', () => {
  test('baixa com a chave no cabeçalho e grava os bytes da mídia', async () => {
    clearKeys();
    process.env.PROVIDER_API_KEY = 'chave-de-teste';
    let seenHeader: string | null = null;
    let seenAgent: string | null = null;
    let seenUrl = '';
    globalThis.fetch = (async (input: any, init?: any) => {
      seenUrl = String(input);
      const headers = new Headers(init?.headers);
      seenHeader = headers.get('dwbr-token-id');
      seenAgent = headers.get('user-agent');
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
      // Sem agente identificado, a borda da rota pode recusar com
      // 403 antes de olhar a chave: o cabeçalho precisa ir sempre.
      expect(seenAgent).toBeTruthy();
      expect(seenUrl).not.toContain('chave-de-teste');
      expect([...readFileSync(filePath)]).toEqual([1, 2, 3, 4]);
    } finally {
      rmSync(filePath, { force: true });
    }
  });

  test('grafias alternativas da chave valem igual, canônica primeiro', async () => {
    for (const alias of ['PROVIDER_APIKEY', 'PROVIDER_KEY'] as const) {
      clearKeys();
      process.env[alias] = 'chave-alias-teste';
      expect(devWorldBRService.hasProviderKey()).toBe(true);
      let seenHeader: string | null = null;
      globalThis.fetch = (async (_input: any, init?: any) => {
        seenHeader = new Headers(init?.headers).get('dwbr-token-id');
        return new Response(new Uint8Array([1]), { headers: { 'content-type': 'audio/mpeg' } });
      }) as typeof fetch;
      await download();
      expect(seenHeader).toBe('chave-alias-teste');
    }
    clearKeys();
    process.env.PROVIDER_API_KEY = '"chave-canonica-teste"';
    process.env.PROVIDER_KEY = 'chave-alias-teste';
    let seenHeader: string | null = null;
    globalThis.fetch = (async (_input: any, init?: any) => {
      seenHeader = new Headers(init?.headers).get('dwbr-token-id');
      return new Response(new Uint8Array([1]), { headers: { 'content-type': 'audio/mpeg' } });
    }) as typeof fetch;
    await download();
    expect(seenHeader).toBe('chave-canonica-teste');
  });

  // A causa interna separa os cenários hospedados sem expor nada ao
  // usuário: é ela que vai para o log e decide o disjuntor.
  test('classifica chave recusada, rota recusando, limite e conteúdo indisponível', async () => {
    clearKeys();
    process.env.PROVIDER_API_KEY = 'chave-de-teste';

    globalThis.fetch = (async () =>
      Response.json({ status: false, code: 'INVALID_API_KEY' }, { status: 401 })) as typeof fetch;
    let failure = await failureOf(download());
    expect(failure.providerFailureKind).toBe('chave_recusada');
    expect(failure.providerStatus).toBe(401);
    expect(failure.providerCode).toBe('INVALID_API_KEY');
    expect(failure.message).not.toContain('INVALID_API_KEY');
    expect(isProviderRouteFailure(failure)).toBe(true);

    globalThis.fetch = (async () =>
      new Response('error code: 1010\n', { status: 403, headers: { 'content-type': 'text/plain' } })) as typeof fetch;
    failure = await failureOf(download());
    expect(failure.providerFailureKind).toBe('rota_recusando');
    expect(failure.providerCode).toBe('borda_1010');
    expect(isProviderRouteFailure(failure)).toBe(true);

    globalThis.fetch = (async () =>
      Response.json({ status: false, code: 'RATE_LIMIT' }, { status: 429 })) as typeof fetch;
    failure = await failureOf(download());
    expect(failure.providerFailureKind).toBe('limite');
    expect(isProviderRouteFailure(failure)).toBe(true);

    globalThis.fetch = (async () =>
      Response.json({ status: false }, { status: 404 })) as typeof fetch;
    failure = await failureOf(download());
    expect(failure.providerFailureKind).toBe('conteudo_indisponivel');
    // Conteúdo indisponível é deste vídeo, não da rota: não fecha
    // o disjuntor para os próximos pedidos.
    expect(isProviderRouteFailure(failure)).toBe(false);

    globalThis.fetch = (async () =>
      new Response('<html>erro</html>', { status: 200, headers: { 'content-type': 'text/html' } })) as typeof fetch;
    failure = await failureOf(download());
    expect(failure.providerFailureKind).toBe('resposta_nao_midia');
  });

  test('prazo da rota é causa própria, separada de cancelamento', async () => {
    clearKeys();
    process.env.PROVIDER_API_KEY = 'chave-de-teste';
    globalThis.fetch = ((_input: any, init?: any) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      })) as typeof fetch;
    const failure = await failureOf(download('audio', 50));
    expect(failure.providerFailureKind).toBe('prazo');
    expect(isProviderRouteFailure(failure)).toBe(true);
  });

  test('sem chave configurada a rota nem tenta e a causa é sem_chave', async () => {
    clearKeys();
    expect(devWorldBRService.hasProviderKey()).toBe(false);
    let fetched = false;
    globalThis.fetch = (async () => {
      fetched = true;
      return new Response(new Uint8Array([1]), { headers: { 'content-type': 'audio/mpeg' } });
    }) as typeof fetch;
    const failure = await failureOf(download('video'));
    expect(failure.providerFailureKind).toBe('sem_chave');
    expect(fetched).toBe(false);
    expect(isProviderRouteFailure(failure)).toBe(false);
  });
});

describe('play: arquivo da rota entregue como veio quando já serve', () => {
  const audioProbe: MediaProbe = {
    durationSeconds: 200, hasAudio: true, hasVideo: false,
    audioCodec: 'mp3', audioBitrateKbps: 192
  };
  const videoProbe: MediaProbe = {
    durationSeconds: 200, hasAudio: true, hasVideo: true,
    audioCodec: 'aac', videoCodec: 'h264', height: 1080
  };

  test('áudio MP3 sem bitrate pedido não recodifica', () => {
    expect(audioAlreadyMp3(audioProbe)).toBe(true);
    expect(audioAlreadyMp3(audioProbe, '192')).toBe(true);
    expect(audioAlreadyMp3(audioProbe, '320')).toBe(true);
    expect(audioAlreadyMp3(audioProbe, '128')).toBe(false);
    expect(audioAlreadyMp3({ ...audioProbe, audioCodec: 'aac' })).toBe(false);
  });

  test('vídeo sem altura pedida não reduz; com teto, só acima dele', () => {
    expect(videoAlreadyWithinCeiling(videoProbe)).toBe(true);
    expect(videoAlreadyWithinCeiling(videoProbe, '1080')).toBe(true);
    expect(videoAlreadyWithinCeiling(videoProbe, '720')).toBe(false);
    expect(videoAlreadyWithinCeiling({ ...videoProbe, hasAudio: false })).toBe(false);
  });
});

describe('play: corrida com atraso entre as saídas de rede', () => {
  const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

  test('principal lenta: a outra entra no atraso e quem entrega cancela a perdedora', async () => {
    let primaryAborted = false;
    const result = await hedgedDownload(
      signal => new Promise<string>((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          primaryAborted = true;
          reject(new Error('cancelado'));
        }, { once: true });
      }),
      async () => { await delay(10); return 'espelho'; },
      30
    );
    expect(result).toBe('espelho');
    expect(primaryAborted).toBe(true);
  });

  test('principal rápida: a outra nem começa', async () => {
    let secondaryStarted = false;
    const result = await hedgedDownload(
      async () => 'rota',
      async () => { secondaryStarted = true; return 'espelho'; },
      30
    );
    expect(result).toBe('rota');
    await delay(50);
    expect(secondaryStarted).toBe(false);
  });

  test('principal falha rápido: a outra começa na hora e o erro final é o dela', async () => {
    const startedAt = Date.now();
    await expect(hedgedDownload(
      async () => { throw new Error('rota recusou'); },
      async () => { throw new Error('espelho recusou'); },
      10_000
    )).rejects.toThrow('espelho recusou');
    expect(Date.now() - startedAt).toBeLessThan(1_000);
  });
});
