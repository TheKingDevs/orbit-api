import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { InvalidParameterError } from '@errors/index';
import { ITranscriptionEngine } from '@interface/ITranscription';
import { transcribeRoute } from '@routes/api/transcribe';
import { publicWelcomeRoute } from '@routes/public/welcome';
import { db } from '@utils/db.util';
import { clearTranscriptionCache, splitChunkRanges, TranscriptionService, TranscriptionServiceImpl } from '@services/transcription.service';
import { TranscribeLanguage, TranscriptionResult } from '@apptypes/transcribe.type';
import { ValidatorUtil } from '@utils/validator.util';

class FakeEngine implements ITranscriptionEngine {
  calls = 0;
  samples = 0;
  sampleRate = 0;
  language: TranscribeLanguage = 'auto';

  async transcribe(samples: Float32Array, sampleRate: number, language: TranscribeLanguage) {
    this.calls += 1;
    this.samples = samples.length;
    this.sampleRate = sampleRate;
    this.language = language;

    return {
      text: 'transcrição de teste',
      language: language === 'auto' ? 'pt' : language
    };
  }
}

let directory = '';
let mp3: Buffer | undefined;
let mp4: Buffer | undefined;

async function createAudio(filename: string, codecArgs: string[]): Promise<Buffer> {
  const ffmpeg = Bun.which('ffmpeg');

  if (!ffmpeg) {
    throw new Error('ffmpeg indisponível.');
  }

  const output = join(directory, filename);
  const proc = Bun.spawn(
    [
      ffmpeg,
      '-y',
      '-hide_banner',
      '-loglevel', 'error',
      '-f', 'lavfi',
      '-i', 'sine=frequency=440:duration=1',
      '-ac', '1',
      '-ar', '16000',
      ...codecArgs,
      output
    ],
    {
      stdout: 'ignore',
      stderr: 'pipe'
    }
  );

  const stderr = await new Response(proc.stderr).text();
  const exitCode = await proc.exited;

  if (exitCode !== 0) {
    throw new Error(stderr || 'ffmpeg falhou ao gerar o áudio de teste.');
  }

  return readFileSync(output);
}

beforeAll(async () => {
  if (!Bun.which('ffmpeg')) return;

  directory = mkdtempSync(join(tmpdir(), 'orbit-transcribe-test-'));
  mp3 = await createAudio('sample.mp3', ['-c:a', 'libmp3lame', '-b:a', '64k']);
  mp4 = await createAudio('sample.mp4', ['-c:a', 'aac', '-b:a', '64k']);
});

afterAll(() => {
  if (directory) rmSync(directory, { recursive: true, force: true });
});

describe('Endpoint /api/transcribe', () => {
  test('Valida language, idioma, lang e rejeita idioma desconhecido', () => {
    expect(ValidatorUtil.validateTranscribePayload({ language: 'PT' }).language).toBe('pt');
    expect(ValidatorUtil.validateTranscribePayload({ idioma: 'en' }).language).toBe('en');
    expect(ValidatorUtil.validateTranscribePayload({ lang: 'auto' }).language).toBe('auto');
    expect(ValidatorUtil.validateTranscribePayload({}).language).toBe('auto');
    expect(() => ValidatorUtil.validateTranscribePayload({ language: 'es' })).toThrow(InvalidParameterError);
  });

  test('Converte MP3 para WAV 16kHz mono antes de transcrever', async () => {
    if (!mp3) {
      console.warn('ffmpeg indisponível; teste de MP3 ignorado.');
      return;
    }

    const engine = new FakeEngine();
    const service = new TranscriptionServiceImpl(engine);
    const result = await service.transcribe(
      { data: mp3, filename: 'sample.mp3', mimeType: 'audio/mpeg' },
      'pt'
    );

    expect(result.text).toBe('transcrição de teste');
    expect(result.language).toBe('pt');
    expect(result.requestedLanguage).toBe('pt');
    expect(result.duration).toBeGreaterThan(0.8);
    expect(result.duration).toBeLessThan(1.3);
    expect(engine.calls).toBe(1);
    expect(engine.sampleRate).toBe(16000);
    expect(engine.samples).toBeGreaterThan(15_000);
    expect(engine.language).toBe('pt');
  }, 30_000);

  test('Aceita MP4 e repassa language auto para o motor', async () => {
    if (!mp4) {
      console.warn('ffmpeg indisponível; teste de MP4 ignorado.');
      return;
    }

    const engine = new FakeEngine();
    const service = new TranscriptionServiceImpl(engine);
    const result = await service.transcribe(
      { data: mp4, filename: 'sample.mp4', mimeType: 'video/mp4' },
      'auto'
    );

    expect(result.language).toBe('pt');
    expect(result.requestedLanguage).toBe('auto');
    expect(result.duration).toBeGreaterThan(0.8);
    expect(result.duration).toBeLessThan(1.3);
    expect(engine.sampleRate).toBe(16000);
    expect(engine.language).toBe('auto');
  }, 30_000);

  test('Rejeita arquivo vazio e formato não suportado', async () => {
    const service = new TranscriptionServiceImpl(new FakeEngine());

    await expect(service.transcribe({ data: new Uint8Array() }, 'auto'))
      .rejects.toBeInstanceOf(InvalidParameterError);

    await expect(service.transcribe(
      { data: new Uint8Array([1, 2, 3]), filename: 'arquivo.txt', mimeType: 'text/plain' },
      'auto'
    )).rejects.toBeInstanceOf(InvalidParameterError);
  });

  test('POST multipart retorna JSON de transcrição', async () => {
    const apiKey = db.getAllUsers().find(u => u.role === 'public')?.apiKey || process.env.PUBLIC_API_KEY || 'public-token';
    const original = TranscriptionService.transcribe;
    const mocked: TranscriptionResult = {
      text: 'olá mundo',
      language: 'en',
      requestedLanguage: 'en',
      duration: 1.25
    };

    TranscriptionService.transcribe = async () => mocked;

    try {
      const form = new FormData();
      form.set('file', new File([new Uint8Array([1, 2, 3])], 'audio.mp3', { type: 'audio/mpeg' }));
      form.set('language', 'en');

      const req = new Request('http://localhost/api/transcribe', {
        method: 'POST',
        headers: { 'x-apikey': apiKey },
        body: form
      });
      const res = await transcribeRoute(req, new URL(req.url));
      const data = await res.json() as any;

      expect(res.status).toBe(200);
      expect(data.success).toBe(true);
      expect(data.message).toBe('Transcrição concluída com sucesso.');
      expect(data.text).toBe('olá mundo');
      expect(data.language).toBe('en');
      expect(data.requestedLanguage).toBe('en');
      expect(data.duration).toBe(1.25);
    } finally {
      TranscriptionService.transcribe = original;
    }
  });

  test('POST com corpo bruto audio/mpeg também é aceito', async () => {
    const apiKey = db.getAllUsers().find(u => u.role === 'public')?.apiKey || process.env.PUBLIC_API_KEY || 'public-token';
    const original = TranscriptionService.transcribe;
    const mocked: TranscriptionResult = {
      text: 'áudio bruto',
      language: 'pt',
      requestedLanguage: 'pt',
      duration: 0.5
    };

    TranscriptionService.transcribe = async () => mocked;

    try {
      const req = new Request('http://localhost/api/transcribe?language=pt', {
        method: 'POST',
        headers: {
          'x-apikey': apiKey,
          'content-type': 'audio/mpeg',
          'x-filename': 'audio.mp3'
        },
        body: new Uint8Array([1, 2, 3])
      });
      const res = await transcribeRoute(req, new URL(req.url));
      const data = await res.json() as any;

      expect(res.status).toBe(200);
      expect(data.text).toBe('áudio bruto');
      expect(data.requestedLanguage).toBe('pt');
    } finally {
      TranscriptionService.transcribe = original;
    }
  });

  test('POST multipart sem arquivo retorna erro de validação', async () => {
    const apiKey = db.getAllUsers().find(u => u.role === 'public')?.apiKey || process.env.PUBLIC_API_KEY || 'public-token';
    const req = new Request('http://localhost/api/transcribe', {
      method: 'POST',
      headers: { 'x-apikey': apiKey },
      body: new FormData()
    });

    await expect(transcribeRoute(req, new URL(req.url)))
      .rejects.toBeInstanceOf(InvalidParameterError);
  });

  test('Lista TTP, ATTP e transcribe no endpoint raiz', async () => {
    const res = await publicWelcomeRoute();
    const data = await res.json() as any;

    expect(data.endpoints.canvas_ttp).toContain('/api/canvas/ttp');
    expect(data.endpoints.canvas_attp).toContain('/api/canvas/attp');
    expect(data.endpoints.transcribe).toContain('/api/transcribe');
  });
});


describe('transcrição rápida sem perder ordem nem qualidade', () => {
  test('corte de trecho procura o silêncio em vez de partir a palavra', () => {
    const sampleRate = 16_000;
    const samples = new Float32Array(sampleRate * 60).fill(0.4);
    // Silêncio entre 23s e 24s: o primeiro corte (janela de 25s)
    // deve cair ali, não aos 25s no meio da fala.
    samples.fill(0, sampleRate * 23, sampleRate * 24);
    const ranges = splitChunkRanges(samples, sampleRate, 25);
    expect(ranges.length).toBeGreaterThanOrEqual(3);
    expect(ranges[0].end).toBeGreaterThanOrEqual(sampleRate * 23);
    expect(ranges[0].end).toBeLessThanOrEqual(sampleRate * 24);
    // Faixas contíguas, sem buraco nem sobreposição.
    for (let i = 1; i < ranges.length; i += 1) {
      expect(ranges[i].start).toBe(ranges[i - 1].end);
    }
    expect(ranges[ranges.length - 1].end).toBe(samples.length);
  });

  test('trechos decodificam em paralelo e o texto mantém a ordem', async () => {
    if (!Bun.which('ffmpeg')) return;
    // WAV de 75s com amplitude diferente por terço, para identificar
    // cada trecho mesmo terminando fora de ordem.
    const sampleRate = 16_000;
    const total = sampleRate * 75;
    const wav = Buffer.alloc(44 + total * 2);
    wav.write('RIFF', 0); wav.writeUInt32LE(36 + total * 2, 4); wav.write('WAVE', 8);
    wav.write('fmt ', 12); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22); wav.writeUInt32LE(sampleRate, 24);
    wav.writeUInt32LE(sampleRate * 2, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
    wav.write('data', 36); wav.writeUInt32LE(total * 2, 40);
    for (let i = 0; i < total; i += 1) {
      const third = Math.floor(i / (sampleRate * 25));
      const amplitude = [0.15, 0.3, 0.45][Math.min(2, third)];
      wav.writeInt16LE(Math.round(Math.sin(i / 10) * amplitude * 32767), 44 + i * 2);
    }
    let active = 0;
    let maxActive = 0;
    const engine: ITranscriptionEngine = {
      async transcribe(samples) {
        active += 1;
        maxActive = Math.max(maxActive, active);
        // Primeiro trecho demora mais: sem ordem preservada, ele
        // apareceria por último no texto.
        const level = Math.max(...Array.from(samples.slice(0, 2000)).map(Math.abs));
        await new Promise(resolve => setTimeout(resolve, level < 0.2 ? 120 : 20));
        active -= 1;
        return { text: `nível ${level.toFixed(2)}`, language: 'pt' };
      }
    };
    clearTranscriptionCache();
    const service = new TranscriptionServiceImpl(engine);
    const result = await service.transcribe(
      { data: wav, filename: 'longo.wav', mimeType: 'audio/wav' },
      'pt'
    );
    expect(maxActive).toBeGreaterThan(1);
    const levels = result.text.split('nível ').filter(Boolean).map(part => parseFloat(part));
    expect(levels.length).toBeGreaterThanOrEqual(3);
    expect(levels[0]).toBeLessThan(levels[levels.length - 1]);
  }, 30_000);

  test('mesmo arquivo em automático e depois pt forçado usa o cache', async () => {
    if (!mp3) return;
    clearTranscriptionCache();
    const engine = new FakeEngine();
    const service = new TranscriptionServiceImpl(engine);
    const auto = await service.transcribe(
      { data: mp3, filename: 'sample.mp3', mimeType: 'audio/mpeg' },
      'auto'
    );
    expect(auto.language).toBe('pt');
    const forced = await service.transcribe(
      { data: mp3, filename: 'sample.mp3', mimeType: 'audio/mpeg' },
      'pt'
    );
    expect(forced.text).toBe(auto.text);
    expect(forced.requestedLanguage).toBe('pt');
    // Uma decodificação só para os dois pedidos.
    expect(engine.calls).toBe(1);
    clearTranscriptionCache();
  }, 30_000);
});
