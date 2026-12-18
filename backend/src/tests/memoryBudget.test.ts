import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createHeavyWorkBudget } from '@utils/heavyWork.util';
import { TtlCache, estimatedByteSize } from '@utils/ttlCache.util';
import { readBodyWithLimit } from '@utils/responseLimit.util';
import { FfmpegService } from '@services/ffmpeg.service';
import { TranscriptionServiceImpl } from '@services/transcription.service';
import type { ITranscriptionEngine } from '@interface/ITranscription';
import { InvalidParameterError } from '@errors/index';

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

describe('Orçamento global de trabalho pesado', () => {
  test('peso 2 é exclusivo e peso 1 divide o orçamento', async () => {
    const budget = createHeavyWorkBudget(2);
    const events: string[] = [];
    const heavy = budget.run(2, async () => {
      events.push('pesado-inicio');
      await sleep(40);
      events.push('pesado-fim');
    });
    const light = budget.run(1, async () => {
      events.push('leve');
    });
    await Promise.all([heavy, light]);
    // O leve esperou o pesado liberar o orçamento inteiro.
    expect(events).toEqual(['pesado-inicio', 'pesado-fim', 'leve']);

    let concurrent = 0;
    let peak = 0;
    await Promise.all([0, 1].map(() => budget.run(1, async () => {
      concurrent += 1;
      peak = Math.max(peak, concurrent);
      await sleep(30);
      concurrent -= 1;
    })));
    expect(peak).toBe(2);
  });

  test('fila é FIFO e cheia responde 429 em vez de acumular', async () => {
    const budget = createHeavyWorkBudget(2, 1);
    const order: number[] = [];
    const first = budget.run(2, async () => { await sleep(40); order.push(1); });
    const second = budget.run(2, async () => { order.push(2); });
    await expect(budget.run(1, async () => undefined)).rejects.toMatchObject({ statusCode: 429 });
    await Promise.all([first, second]);
    expect(order).toEqual([1, 2]);
  });

  test('trabalho pesado dentro de outro não trava esperando o pai', async () => {
    const budget = createHeavyWorkBudget(2);
    const result = await budget.run(2, async () => budget.run(2, async () => 'ok'));
    expect(result).toBe('ok');
    expect(budget.activeWeight).toBe(0);
  });

  test('peso acima do orçamento é limitado ao total', async () => {
    const budget = createHeavyWorkBudget(2);
    await expect(budget.run(99, async () => 'ok')).resolves.toBe('ok');
  });
});

describe('Tetos de memória', () => {
  test('cache de metadados respeita teto de bytes, não só de entradas', () => {
    const cache = new TtlCache<{ text: string }>(60_000, 200, 1024, estimatedByteSize);
    for (let i = 0; i < 50; i++) cache.set(`k${i}`, { text: 'x'.repeat(200) });
    expect(cache.byteSize).toBeLessThanOrEqual(1024);
    expect(cache.size).toBeLessThan(50);
  });

  test('imagem com dimensões enormes é recusada antes de decodificar', async () => {
    // Cabeçalho PNG válido declarando 8000x8000 num arquivo minúsculo.
    const header = Buffer.alloc(33);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header, 0);
    header.writeUInt32BE(13, 8);
    header.write('IHDR', 12, 'ascii');
    header.writeUInt32BE(8000, 16);
    header.writeUInt32BE(8000, 20);
    await expect(FfmpegService.process(header, ['blur']))
      .rejects.toBeInstanceOf(InvalidParameterError);
  });

  test('leitura de corpo com tamanho declarado devolve os bytes exatos', async () => {
    const body = new Uint8Array(100_000).map((_, i) => i % 251);
    const response = new Response(body, {
      headers: { 'content-length': String(body.byteLength) }
    });
    const read = await readBodyWithLimit(response, 1024 * 1024);
    expect(read.byteLength).toBe(body.byteLength);
    expect(read[99_999]).toBe(body[99_999]);

    const overflow = new Response(new Uint8Array(2048), {
      headers: { 'content-length': '10' }
    });
    const readOverflow = await readBodyWithLimit(overflow, 1024 * 1024);
    expect(readOverflow.byteLength).toBe(2048);
  });
});

describe('Transcrição em fluxo', () => {
  test('áudio longo é decodificado por trechos e o buffer do upload é solto', async () => {
    const ffmpeg = Bun.which('ffmpeg');
    if (!ffmpeg) return;
    const directory = mkdtempSync(join(tmpdir(), 'orbit-mem-test-'));
    try {
      const output = join(directory, 'longo.wav');
      const proc = Bun.spawn([
        ffmpeg, '-y', '-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=65',
        '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', output
      ], { stdout: 'ignore', stderr: 'pipe' });
      expect(await proc.exited).toBe(0);

      const chunkLengths: number[] = [];
      let call = 0;
      const engine: ITranscriptionEngine = {
        async transcribe(samples) {
          chunkLengths.push(samples.length);
          call += 1;
          const words = Array.from(
            { length: 12 },
            (_, i) => `palavra${call}x${i} variada${i} trecho${call}`
          );
          return { text: words.join(' '), language: 'pt' };
        }
      };
      const service = new TranscriptionServiceImpl(engine);
      const input = {
        data: new Uint8Array(readFileSync(output)),
        filename: 'longo.wav',
        mimeType: 'audio/wav'
      };
      const result = await service.transcribe(input, 'pt');
      expect(result.duration).toBeGreaterThan(64);
      expect(chunkLengths.length).toBeGreaterThanOrEqual(3);
      // Nenhum trecho passa da janela de 25s: o WAV inteiro nunca
      // vira um Float32Array único.
      expect(Math.max(...chunkLengths)).toBeLessThanOrEqual(25 * 16_000);
      // Posse transferida: o buffer do upload foi solto pelo serviço.
      expect(input.data.byteLength).toBe(0);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 60_000);
});
