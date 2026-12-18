import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync, writeFileSync } from 'fs';
import { markCacheHit } from '@utils/cacheHit.util';
import { extname, join, resolve } from 'path';
import { DangerError, InvalidParameterError } from '@errors/index';
import { ITranscriptionEngine, ITranscriptionService, TranscriptionInput } from '@interface/ITranscription';
import { TranscribeLanguage, TranscriptionResult } from '@apptypes/transcribe.type';
import { Logger } from '@utils/logger';
import { getTempDir } from '@utils/temp.util';
import { transcriptionTimeoutMs, transcriptionProcessTimeoutMs } from '@utils/timeout.util';
import { createHash } from 'crypto';
import { availableParallelism } from 'os';
import { InFlightDedupe, TtlCache } from '@utils/ttlCache.util';
import { childProcessEnv } from '@utils/subprocess.util';
import { Semaphore } from '@utils/semaphore.util';
import { audioRms, isDegenerateTranscript, trimSilence } from '@utils/transcriptionQuality.util';

const MAX_DURATION_SECONDS = 10 * 60;
const MAX_ACTIVE_TRANSCRIPTIONS = 2;
let activeTranscriptions = 0;
const MODEL_BASE_URL = 'https://huggingface.co/csukuangfj/sherpa-onnx-whisper-tiny/resolve/main';
const MODEL_FILES = [
  'tiny-encoder.int8.onnx',
  'tiny-decoder.int8.onnx',
  'tiny-tokens.txt'
];

const ALLOWED_EXTENSIONS = new Set([
  'mp3', 'mp4', 'm4a', 'wav', 'ogg', 'oga', 'opus', 'webm', 'mov', 'aac', 'flac', 'bin'
]);

const EXTENSION_BY_MIME: Record<string, string> = {
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'video/mp4': 'mp4',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/ogg': 'ogg',
  'audio/opus': 'opus',
  'audio/webm': 'webm',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'audio/aac': 'aac',
  'audio/flac': 'flac',
  'audio/x-flac': 'flac',
  'application/octet-stream': 'bin'
};

interface WavData {
  samples: Float32Array;
  sampleRate: number;
}

/**
 * Cache por conteúdo (10 min): repetir o mesmo arquivo — ou resumir
 * logo depois de transcrever — não decodifica de novo.
 */
const transcriptionCache = new TtlCache<TranscriptionResult>(10 * 60 * 1000, 50);
// Mesmo arquivo enviado ao mesmo tempo (ex.: transcrever e resumir em
// paralelo) decodifica uma vez só.
const transcriptionInFlight = new InFlightDedupe<TranscriptionResult>();

export function clearTranscriptionCache(): void {
  transcriptionCache.clear();
}


/**
 * Faixas dos trechos de um áudio longo. O corte procura o ponto mais
 * silencioso perto do fim de cada janela em vez de cortar no meio de
 * uma palavra: palavra partida gera texto errado e, às vezes, o loop
 * repetitivo que obriga refazer o trecho inteiro.
 */
export function splitChunkRanges(
  samples: Float32Array,
  sampleRate: number,
  chunkSeconds: number
): Array<{ start: number; end: number }> {
  const chunkSize = Math.floor(sampleRate * chunkSeconds);
  const ranges: Array<{ start: number; end: number }> = [];
  let start = 0;
  while (start < samples.length) {
    let end = Math.min(samples.length, start + chunkSize);
    if (end < samples.length) {
      // Janela de busca do silêncio: últimos 4s do trecho, em blocos
      // de 100ms; fica o bloco de menor energia média.
      const searchFrom = Math.max(start + Math.floor(chunkSize * 0.6), end - sampleRate * 4);
      const block = Math.max(1, Math.floor(sampleRate * 0.1));
      let bestAt = end;
      let bestEnergy = Number.POSITIVE_INFINITY;
      for (let at = searchFrom; at + block <= end; at += block) {
        let energy = 0;
        for (let i = at; i < at + block; i += 8) energy += samples[i] * samples[i];
        if (energy < bestEnergy) {
          bestEnergy = energy;
          bestAt = at + Math.floor(block / 2);
        }
      }
      if (bestAt > start + sampleRate) end = bestAt;
    }
    ranges.push({ start, end });
    start = end;
  }
  return ranges;
}

class TranscriptionServiceImpl implements ITranscriptionService {
  constructor(private readonly engine: ITranscriptionEngine = new SherpaWhisperEngine()) {}

  /** Aquece o motor em segundo plano: o primeiro usuário não paga a carga do modelo. */
  async warmUp(): Promise<void> {
    const engine = this.engine as { warmUp?: () => Promise<void> };
    await engine.warmUp?.();
  }

  async transcribe(input: TranscriptionInput, language: TranscribeLanguage): Promise<TranscriptionResult> {
    const cacheKey = this.cacheKey(input, language);
    const cached = cacheKey ? transcriptionCache.get(cacheKey) : undefined;
    if (cached && !isDegenerateTranscript(cached.text)) {
      markCacheHit();
      return { ...cached, requestedLanguage: language };
    }
    // Mesmo arquivo já transcrito em detecção automática e o idioma
    // detectado é o pedido agora: o texto é o mesmo, não decodifica
    // de novo só porque o pedido forçou o idioma.
    if (language !== 'auto') {
      const autoKey = this.cacheKey(input, 'auto');
      const autoCached = autoKey ? transcriptionCache.get(autoKey) : undefined;
      if (
        autoCached &&
        autoCached.language === language &&
        !isDegenerateTranscript(autoCached.text)
      ) {
        markCacheHit();
        return { ...autoCached, requestedLanguage: language };
      }
    }
    if (cacheKey) {
      return transcriptionInFlight.run(cacheKey, () => this.transcribeOnce(input, language, cacheKey));
    }
    return this.transcribeOnce(input, language, cacheKey);
  }

  private async transcribeOnce(
    input: TranscriptionInput,
    language: TranscribeLanguage,
    cacheKey: string | undefined
  ): Promise<TranscriptionResult> {

    if (activeTranscriptions >= MAX_ACTIVE_TRANSCRIPTIONS) {
      throw new DangerError('O serviço de transcrição está ocupado. Tente novamente em instantes.', 503);
    }

    activeTranscriptions += 1;
    const operation = this.transcribeInternal(input, language);
    let released = false;
    const releaseSlot = () => {
      if (released) return;
      released = true;
      activeTranscriptions = Math.max(0, activeTranscriptions - 1);
    };
    void operation.then(releaseSlot, releaseSlot);

    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const timeoutError = new DangerError(
      'A transcrição excedeu o tempo limite. Envie um áudio mais curto ou use um trabalho em segundo plano para áudios longos.',
      504
    );
    try {
      const result = await Promise.race([
        operation,
        new Promise<never>((_, reject) => {
          timeoutId = setTimeout(() => {
            // O slot só é liberado quando a operação termina de fato:
            // liberar no timeout permitia empilhar transcrições além
            // do teto de concorrência enquanto as antigas rodavam.
            reject(timeoutError);
          }, transcriptionTimeoutMs());
        })
      ]);
      if (cacheKey) {
        transcriptionCache.set(cacheKey, result);
        // E sob o idioma detectado: pedido seguinte forçando esse
        // idioma (ou automático) reaproveita em vez de decodificar.
        if (result.language === 'pt' || result.language === 'en') {
          const detectedKey = this.cacheKey(input, result.language);
          if (detectedKey && detectedKey !== cacheKey) {
            transcriptionCache.set(detectedKey, result);
          }
        }
      }
      return result;
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
    }
  }

  private cacheKey(input: TranscriptionInput, language: TranscribeLanguage): string | undefined {
    try {
      const data = input.data instanceof Uint8Array ? input.data : new Uint8Array(input.data);
      if (data.byteLength === 0) return undefined;
      return `${language}:${createHash('sha256').update(data).digest('hex')}`;
    } catch {
      return undefined;
    }
  }

  private async transcribeInternal(input: TranscriptionInput, language: TranscribeLanguage): Promise<TranscriptionResult> {
    const data = input.data instanceof Uint8Array
      ? input.data
      : new Uint8Array(input.data);

    if (data.byteLength === 0) {
      throw new InvalidParameterError('O arquivo de áudio/vídeo está vazio.');
    }

    const extension = this.resolveExtension(input.filename, input.mimeType);

    if (!extension) {
      throw new InvalidParameterError(
        'Formato não suportado. Envie um arquivo MP3 ou MP4.',
        [{ field: 'file', message: 'Envie um arquivo MP3 ou MP4.' }]
      );
    }

    const ffmpeg = Bun.which('ffmpeg');

    if (!ffmpeg) {
      throw new DangerError('Não foi possível transcrever agora. Tente novamente mais tarde.');
    }

    const ffprobe = Bun.which('ffprobe');
    const directory = mkdtempSync(join(getTempDir(), 'orbit-transcribe-'));
    const inputPath = join(directory, `input.${extension}`);
    const wavPath = join(directory, 'audio.wav');

    try {
      writeFileSync(inputPath, data);

      // Análise de duração e conversão em paralelo: em série, a
      // análise somava seu tempo inteiro antes de converter.
      await Promise.all([
        ffprobe ? this.assertDuration(ffprobe, inputPath) : Promise.resolve(),
        this.convertToWav(ffmpeg, inputPath, wavPath)
      ]);

      const wav = this.readWav(Buffer.from(await Bun.file(wavPath).arrayBuffer()));

      if (wav.samples.length === 0) {
        throw new InvalidParameterError('O arquivo enviado não contém áudio.');
      }

      const durationSeconds = wav.samples.length / wav.sampleRate;
      const samples = trimSilence(wav.samples, wav.sampleRate);
      if (audioRms(samples) < 0.002) {
        throw new DangerError('Não foi possível reconhecer fala neste áudio. Envie um áudio mais claro.', 422);
      }
      // Áudio longo vai em trechos: o reconhecedor tem janela curta e
      // texto longo de uma vez entra em loop repetitivo.
      let result = durationSeconds > 28
        ? await this.transcribeInChunks(samples, wav.sampleRate, language)
        : await this.engine.transcribe(samples, wav.sampleRate, language);
      if (isDegenerateTranscript(result.text)) {
        // Nova tentativa em trechos menores, que reinicia o contexto
        // do reconhecedor a cada trecho.
        result = await this.transcribeInChunks(samples, wav.sampleRate, language, 12);
      }
      if (!result.text.trim() || isDegenerateTranscript(result.text)) {
        // Loop repetitivo nunca é sucesso nem entra no cache.
        throw new DangerError('Não foi possível reconhecer a fala deste áudio. Envie um áudio mais claro.', 422);
      }

      return {
        text: result.text.trim(),
        language: result.language || (language === 'auto' ? 'unknown' : language),
        requestedLanguage: language,
        duration: Number(durationSeconds.toFixed(2))
      };
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }

  private async transcribeInChunks(
    samples: Float32Array,
    sampleRate: number,
    language: TranscribeLanguage,
    chunkSeconds = 25
  ): Promise<{ text: string; language: string }> {
    const ranges = splitChunkRanges(samples, sampleRate, chunkSeconds)
      .filter(range => range.end - range.start >= sampleRate * 0.5);
    // Trechos decodificam em paralelo (até 3): em série, um áudio de
    // poucos minutos somava o tempo de cada trecho e passava de um
    // minuto mesmo com o motor ocioso entre eles. A ordem do texto é
    // a ordem dos trechos, não a de término.
    const chunkSemaphore = new Semaphore(3);
    const parts = await Promise.all(
      ranges.map(range =>
        chunkSemaphore.run(async (): Promise<{ text: string; language: string }> => {
          const chunk = samples.subarray(range.start, range.end);
          if (audioRms(chunk) < 0.002) return { text: '', language: '' };
          const part = await this.engine.transcribe(chunk, sampleRate, language);
          const text = part.text.trim();
          if (text && !isDegenerateTranscript(text)) return { text, language: part.language };
          if (chunkSeconds > 12) {
            // Trecho degenerado (ex.: detecção automática de idioma
            // errada num trecho longo) é refeito em pedaços menores,
            // que reiniciam o contexto, antes de ser descartado —
            // descartar direto perdia a fala inteira do trecho.
            const retry = await this.transcribeInChunks(chunk, sampleRate, language, 12);
            if (retry.text && !isDegenerateTranscript(retry.text)) return retry;
          }
          // Sem recuperação, o trecho degenerado é descartado e não
          // contamina o todo.
          return { text: '', language: part.language };
        })
      )
    );
    return {
      text: parts.map(part => part.text).filter(Boolean).join(' ').trim(),
      language: parts.find(part => part.language)?.language ?? ''
    };
  }

  private resolveExtension(filename?: string, mimeType?: string): string | undefined {
    const extension = filename ? extname(filename).slice(1).toLowerCase() : '';

    if (ALLOWED_EXTENSIONS.has(extension)) return extension;

    const mime = (mimeType || '').split(';')[0].trim().toLowerCase();
    const mimeExtension = EXTENSION_BY_MIME[mime];

    if (mimeExtension) return mimeExtension;

    if (mime.startsWith('audio/') || mime.startsWith('video/')) return 'bin';

    return undefined;
  }

  private async assertDuration(ffprobe: string, inputPath: string): Promise<void> {
    const proc = Bun.spawn(
      [
        ffprobe,
        '-v', 'error',
        '-protocol_whitelist', 'file',
        '-show_entries', 'format=duration',
        '-of', 'default=noprint_wrappers=1:nokey=1',
        inputPath
      ],
      {
        stdout: 'pipe',
        stderr: 'ignore',
        env: childProcessEnv()
      }
    );

    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      proc.kill();
    }, transcriptionProcessTimeoutMs());
    timeout.unref?.();

    const output = await new Response(proc.stdout).text();
    const exitCode = await proc.exited;
    clearTimeout(timeout);

    if (timedOut) throw new DangerError('A análise do áudio excedeu o tempo limite.', 504);

    if (exitCode !== 0) return;

    const duration = Number.parseFloat(output.trim());

    if (Number.isFinite(duration) && duration > MAX_DURATION_SECONDS) {
      throw new InvalidParameterError(
        `Áudio muito longo. O limite é de ${MAX_DURATION_SECONDS / 60} minutos.`,
        [{ field: 'file', message: `Duração detectada: ${Math.ceil(duration)} segundos.` }]
      );
    }
  }

  private async convertToWav(ffmpeg: string, inputPath: string, outputPath: string): Promise<void> {
    const proc = Bun.spawn(
      [
        ffmpeg,
        '-y',
        '-nostdin',
        '-hide_banner',
        '-loglevel', 'error',
        '-protocol_whitelist', 'file',
        '-i', inputPath,
        '-vn',
        '-acodec', 'pcm_s16le',
        '-ac', '1',
        '-ar', '16000',
        '-t', String(MAX_DURATION_SECONDS),
        outputPath
      ],
      {
        stdout: 'ignore',
        stderr: 'pipe',
        env: childProcessEnv()
      }
    );

    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      proc.kill();
    }, transcriptionProcessTimeoutMs());
    timeout.unref?.();

    await new Response(proc.stderr).text();
    const exitCode = await proc.exited;
    clearTimeout(timeout);

    if (timedOut) throw new DangerError('A conversão do áudio excedeu o tempo limite.', 504);

    if (exitCode !== 0) {
      throw new InvalidParameterError(
        'Não foi possível processar o arquivo de áudio/vídeo.',
        [{ field: 'file', message: 'O arquivo enviado não é um áudio ou vídeo válido.' }]
      );
    }
  }

  private readWav(buffer: Buffer): WavData {
    if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
      throw new InvalidParameterError('Não foi possível processar este áudio. Tente com outro arquivo.');
    }

    let offset = 12;
    let audioFormat = 0;
    let channels = 0;
    let sampleRate = 0;
    let bitsPerSample = 0;
    let dataOffset = -1;
    let dataSize = 0;

    while (offset + 8 <= buffer.length) {
      const id = buffer.toString('ascii', offset, offset + 4);
      const size = buffer.readUInt32LE(offset + 4);
      const body = offset + 8;

      if (id === 'fmt ') {
        audioFormat = buffer.readUInt16LE(body);
        channels = buffer.readUInt16LE(body + 2);
        sampleRate = buffer.readUInt32LE(body + 4);
        bitsPerSample = buffer.readUInt16LE(body + 14);
      } else if (id === 'data') {
        dataOffset = body;
        dataSize = Math.min(size, buffer.length - body);
        break;
      }

      offset = body + size + (size % 2);
    }

    if (audioFormat !== 1 || channels < 1 || bitsPerSample !== 16 || dataOffset < 0 || sampleRate < 1) {
      throw new InvalidParameterError('Não foi possível processar este áudio. Tente com outro arquivo.');
    }

    if (dataSize % 2 !== 0) dataSize -= 1;

    const sampleCount = Math.floor(dataSize / (2 * channels));
    const samples = new Float32Array(sampleCount);
    const view = new DataView(buffer.buffer, buffer.byteOffset + dataOffset, dataSize);

    for (let index = 0; index < sampleCount; index += 1) {
      samples[index] = view.getInt16(index * channels * 2, true) / 32768;
    }

    return { samples, sampleRate };
  }
}

class SherpaWhisperEngine implements ITranscriptionEngine {
  // Um reconhecedor por idioma, criado uma vez: trocar o idioma no
  // reconhecedor único recarregava o modelo a cada alternância
  // (automático -> pt -> automático) e serializava tudo numa fila.
  // Decodificações simultâneas têm teto próprio: trechos do mesmo
  // áudio e pedidos vizinhos dividem o motor sem empilhar sem limite.
  private readonly recognizers = new Map<string, Promise<any>>();
  private readonly decodeSemaphore = new Semaphore(3);
  private modelReady?: Promise<string>;

  async warmUp(): Promise<void> {
    // Automático e português aquecidos: são os pedidos comuns e o
    // primeiro usuário não paga a carga do modelo.
    await Promise.all([this.getRecognizer(''), this.getRecognizer('pt')]);
  }

  async transcribe(
    samples: Float32Array,
    sampleRate: number,
    language: TranscribeLanguage
  ): Promise<{ text: string; language: string }> {
    const desiredLanguage = language === 'auto' ? '' : language;
    return this.decodeSemaphore.run(async () => {
      const recognizer = await this.getRecognizer(desiredLanguage);
      const stream = recognizer.createStream();
      stream.acceptWaveform({ samples, sampleRate });
      const result = await recognizer.decodeAsync(stream);
      const detectedLanguage = typeof result?.lang === 'string' && result.lang
        ? result.lang
        : desiredLanguage || 'unknown';

      return {
        text: typeof result?.text === 'string' ? result.text.trim() : '',
        language: detectedLanguage
      };
    });
  }

  private getRecognizer(language: string): Promise<any> {
    let recognizer = this.recognizers.get(language);
    if (!recognizer) {
      recognizer = (async () => {
        let sherpa: any;
        try {
          sherpa = await import('sherpa-onnx-node');
        } catch {
          throw new DangerError('Não foi possível transcrever agora. Tente novamente mais tarde.', 503);
        }
        const modelDirectory = await this.ensureModel();
        return sherpa.OfflineRecognizer.createAsync(
          this.buildConfig(modelDirectory, language)
        );
      })();
      recognizer.catch(() => {
        this.recognizers.delete(language);
      });
      this.recognizers.set(language, recognizer);
    }
    return recognizer;
  }

  private buildConfig(modelDirectory: string, language: string): any {
    const configuredThreads = Number(process.env.WHISPER_THREADS);
    const numThreads = Number.isFinite(configuredThreads) && configuredThreads > 0
      ? Math.min(8, Math.floor(configuredThreads))
      : Math.max(1, Math.min(4, availableParallelism()));

    return {
      featConfig: {
        sampleRate: 16000,
        featureDim: 80
      },
      modelConfig: {
        whisper: {
          encoder: join(modelDirectory, 'tiny-encoder.int8.onnx'),
          decoder: join(modelDirectory, 'tiny-decoder.int8.onnx'),
          language,
          task: 'transcribe'
        },
        tokens: join(modelDirectory, 'tiny-tokens.txt'),
        numThreads,
        provider: 'cpu',
        debug: 0
      }
    };
  }

  private ensureModel(): Promise<string> {
    if (!this.modelReady) {
      this.modelReady = this.prepareModel();
      this.modelReady.catch(() => {
        this.modelReady = undefined;
      });
    }

    return this.modelReady;
  }

  private async prepareModel(): Promise<string> {
    const directory = this.resolveModelDirectory();

    if (this.hasModel(directory)) return directory;

    if (process.env.WHISPER_AUTO_DOWNLOAD === 'false') {
      throw new DangerError(
        'Não foi possível transcrever agora. Tente novamente mais tarde.',
        503
      );
    }

    mkdirSync(directory, { recursive: true });
    Logger.info(`Baixando modelo Whisper Tiny (~103 MB) para ${directory}...`, 'Transcription');

    for (const filename of MODEL_FILES) {
      const destination = join(directory, filename);

      if (this.hasModelFile(destination)) continue;

      const temporary = `${destination}.part`;

      try {
        const response = await fetch(`${MODEL_BASE_URL}/${filename}`, {
          signal: AbortSignal.timeout(300_000)
        });

        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`);
        }

        // Teto de tamanho do modelo: resposta sem limite encheria o disco.
        const maxModelBytes = 200 * 1024 * 1024;
        const declared = Number(response.headers.get('content-length') || 0);
        if (Number.isFinite(declared) && declared > maxModelBytes) {
          throw new Error('arquivo do modelo maior que o limite permitido');
        }
        if (!response.body) throw new Error('resposta vazia ao baixar o modelo');
        const reader = response.body.getReader();
        const writer = Bun.file(temporary).writer();
        let total = 0;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value) continue;
            total += value.byteLength;
            if (total > maxModelBytes) {
              await reader.cancel().catch(() => undefined);
              throw new Error('arquivo do modelo maior que o limite permitido');
            }
            writer.write(value);
          }
          await writer.end();
        } catch (streamError) {
          try { await writer.end(); } catch { /* arquivo parcial removido abaixo */ }
          throw streamError;
        }
        renameSync(temporary, destination);
      } catch (error: any) {
        if (existsSync(temporary)) rmSync(temporary, { force: true });

        throw new DangerError(
          'Não foi possível transcrever agora. Tente novamente mais tarde.',
          503
        );
      }
    }

    if (!this.hasModel(directory)) {
      throw new DangerError('Não foi possível transcrever agora. Tente novamente mais tarde.', 503);
    }

    Logger.success('Modelo Whisper Tiny pronto para uso local.', 'Transcription');
    return directory;
  }

  private resolveModelDirectory(): string {
    if (process.env.WHISPER_MODEL_DIR) {
      return resolve(process.env.WHISPER_MODEL_DIR);
    }

    const candidates = [
      resolve(process.cwd(), 'models/whisper-tiny'),
      resolve(process.cwd(), 'models/sherpa-onnx-whisper-tiny'),
      resolve(process.cwd(), 'sherpa-onnx-whisper-tiny')
    ];

    return candidates.find(candidate => this.hasModel(candidate)) ?? candidates[0];
  }

  private hasModel(directory: string): boolean {
    return MODEL_FILES.every(filename => this.hasModelFile(join(directory, filename)));
  }

  private hasModelFile(path: string): boolean {
    try {
      return existsSync(path) && statSync(path).size > 0;
    } catch {
      return false;
    }
  }
}

export { SherpaWhisperEngine, TranscriptionServiceImpl };
export const TranscriptionService = new TranscriptionServiceImpl();
