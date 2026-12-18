import { DangerError, InvalidParameterError } from '@errors/index';
import { fetchSafeUrl } from '@utils/urlSecurity.util';
import { dirname, join } from 'node:path';
import { existsSync } from 'node:fs';
import { InFlightDedupe, TtlCache, hashBytes, estimatedByteSize } from '@utils/ttlCache.util';
import { runHeavyWork } from '@utils/heavyWork.util';
import { lowPriorityArgv } from '@utils/cpuBudget.util';

const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
// Para reconhecimento bastam os primeiros segundos: pelo link, lê no
// máximo este tanto do início do áudio em vez do arquivo inteiro.
const MAX_LINK_BYTES = 12 * 1024 * 1024;
const PROCESS_TIMEOUT_MS = 45_000;
// Mesmo áudio, mesmo resultado: cache curto + dedupe evitam repetir
// a partida do processo e a consulta externa.
const shazamCache = new TtlCache<Record<string, unknown>>(10 * 60 * 1000, 100, 2 * 1024 * 1024, estimatedByteSize);
const shazamInFlight = new InFlightDedupe<Record<string, unknown>>();
const MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_CONCURRENT_JOBS = 2;
let activeJobs = 0;

async function readLimited(stream: ReadableStream<Uint8Array>, limit: number): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new Error('output-limit');
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const output = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}


/**
 * Localiza o script de reconhecimento em desenvolvimento (src/services),
 * no binário compilado (dist/) e a partir do diretório de trabalho.
 */
function resolveShazamScript(): string {
  const candidates = [
    process.env.SHAZAM_SCRIPT?.trim(),
    join(import.meta.dir, '..', '..', 'scripts', 'shazam_recognize.py'),
    join(dirname(process.execPath), '..', 'scripts', 'shazam_recognize.py'),
    join(process.cwd(), 'scripts', 'shazam_recognize.py')
  ].filter((candidate): candidate is string => Boolean(candidate));
  return candidates.find(candidate => existsSync(candidate)) ?? candidates[1];
}

class ShazamUploadServiceImpl {
  async recognize(data: Uint8Array): Promise<Record<string, unknown>> {
    const cacheKey = data.byteLength && data.byteLength <= MAX_UPLOAD_BYTES ? hashBytes(data) : '';
    const cached = cacheKey ? shazamCache.get(cacheKey) : undefined;
    if (cached) return cached;
    if (!cacheKey) return runHeavyWork(1, () => this.recognizeInternal(data));
    return shazamInFlight.run(cacheKey, async () => {
      const result = await runHeavyWork(1, () => this.recognizeInternal(data));
      shazamCache.set(cacheKey, result);
      return result;
    });
  }

  private async recognizeInternal(data: Uint8Array): Promise<Record<string, unknown>> {
    if (data.byteLength === 0) throw new InvalidParameterError('O arquivo de áudio está vazio.');
    if (data.byteLength > MAX_UPLOAD_BYTES) {
      throw new DangerError('Arquivo muito grande. O limite é de 50 MB.', 413);
    }
    if (activeJobs >= MAX_CONCURRENT_JOBS) {
      throw new DangerError('O reconhecimento de áudio está ocupado. Tente novamente em instantes.', 429);
    }

    const configuredPython = process.env.SHAZAM_PYTHON?.trim();
    const python = configuredPython
      ? (Bun.which(configuredPython) ?? configuredPython)
      : Bun.which('python3');
    if (!python) throw new DangerError('Não foi possível identificar o áudio agora. Tente novamente mais tarde.', 503);

    activeJobs += 1;
    let child: Bun.PipedSubprocess | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    try {
      child = Bun.spawn(
        lowPriorityArgv([python, '-I', resolveShazamScript()]),
        {
          stdin: 'pipe',
          stdout: 'pipe',
          stderr: 'pipe',
          // Sem repassar o proxy de saída, o processo filho tenta conexão
          // direta e o reconhecimento falha em ambientes com egresso
          // controlado. Só variáveis de proxy são repassadas.
          env: {
            PYTHONDONTWRITEBYTECODE: '1',
            ...(process.env.HTTPS_PROXY ? { HTTPS_PROXY: process.env.HTTPS_PROXY } : {}),
            ...(process.env.https_proxy ? { https_proxy: process.env.https_proxy } : {}),
            ...(process.env.HTTP_PROXY ? { HTTP_PROXY: process.env.HTTP_PROXY } : {}),
            ...(process.env.http_proxy ? { http_proxy: process.env.http_proxy } : {}),
            ...(process.env.NO_PROXY ? { NO_PROXY: process.env.NO_PROXY } : {}),
            ...(process.env.no_proxy ? { no_proxy: process.env.no_proxy } : {})
          }
        }
      );

      timeout = setTimeout(() => {
        timedOut = true;
        child?.kill();
      }, PROCESS_TIMEOUT_MS);
      timeout.unref?.();

      const stdin = child.stdin;
      const writeInput = (async () => {
        await stdin.write(data);
        await stdin.end();
      })();
      const outputPromise = readLimited(child.stdout, MAX_OUTPUT_BYTES);
      const errorPromise = readLimited(child.stderr, 16 * 1024);
      const [output, _stderr, exitCode] = await Promise.all([
        outputPromise,
        errorPromise,
        child.exited,
        writeInput
      ]).then(([stdout, stderr, code]) => [stdout, stderr, code] as const);
      clearTimeout(timeout);

      if (timedOut) throw new DangerError('O reconhecimento excedeu o tempo máximo de processamento.', 504);
      if (exitCode !== 0) throw new DangerError('Não foi possível identificar este áudio. Tente com outro arquivo.', 422);

      try {
        const parsed: unknown = JSON.parse(new TextDecoder().decode(output));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid-result');
        return parsed as Record<string, unknown>;
      } catch {
        throw new DangerError('Não foi possível identificar este áudio agora. Tente novamente.', 502);
      }
    } catch (error) {
      if (child && !child.killed) child.kill();
      if (timedOut) throw new DangerError('O reconhecimento excedeu o tempo máximo de processamento.', 504);
      if (error instanceof DangerError || error instanceof InvalidParameterError) throw error;
      if (error instanceof Error && error.message === 'output-limit') {
        throw new DangerError('A resposta do reconhecimento excedeu o limite permitido.', 502);
      }
      throw new DangerError('Não foi possível identificar o áudio agora. Tente novamente mais tarde.', 503);
    } finally {
      if (timeout) clearTimeout(timeout);
      activeJobs -= 1;
    }
  }
  /**
   * Reconhece a partir de um link público: baixa o início do áudio com
   * a busca segura (validação de URL/redirects) e reconhece localmente,
   * pelo mesmo caminho do arquivo enviado — sem depender de provedor
   * externo nem da chave dele, que era a causa do erro temporário.
   */
  async recognizeUrl(audioUrl: string): Promise<Record<string, unknown>> {
    let response: Response;
    try {
      response = await fetchSafeUrl(audioUrl, {
        headers: { Accept: 'audio/*,*/*', Range: `bytes=0-${MAX_LINK_BYTES - 1}` },
        signal: AbortSignal.timeout(60_000)
      }, { fieldName: 'audioUrl' });
    } catch (error) {
      if (error instanceof InvalidParameterError) throw error;
      throw new DangerError('Não foi possível baixar o áudio do link informado.', 502);
    }
    if (!response.ok && response.status !== 206) {
      await response.body?.cancel().catch(() => undefined);
      throw new DangerError('Não foi possível baixar o áudio do link informado.', 502);
    }
    if (!response.body) {
      throw new DangerError('Não foi possível baixar o áudio do link informado.', 502);
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (total < MAX_LINK_BYTES) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        const slice = value.byteLength > MAX_LINK_BYTES - total
          ? value.slice(0, MAX_LINK_BYTES - total)
          : value;
        chunks.push(slice);
        total += slice.byteLength;
      }
    } catch {
      throw new DangerError('Não foi possível baixar o áudio do link informado.', 502);
    } finally {
      await reader.cancel().catch(() => undefined);
    }
    if (total === 0) throw new InvalidParameterError('O áudio do link informado está vazio.');
    const data = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      data.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return this.recognize(data);
  }
}

export const ShazamUploadService = new ShazamUploadServiceImpl();
