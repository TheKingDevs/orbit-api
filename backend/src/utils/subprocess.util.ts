import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';

export interface RunCommandOptions {
  timeoutMs?: number;
  maxOutputBytes?: number;
  cwd?: string;
  env?: Record<string, string | undefined>;
  /** Aborto externo (cancelamento/prazo do trabalho): mata o processo. */
  signal?: AbortSignal;
}

export interface RunCommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/**
 * Executa um binário local sem shell: os argumentos vão em array, nunca
 * interpolados em uma linha de comando, e a entrada do usuário nunca
 * chega aqui sem antes passar pela validação de URL da rota. O processo
 * é morto ao estourar o tempo limite e a saída é limitada em bytes.
 */
export async function runCommand(
  argv: string[],
  options: RunCommandOptions = {}
): Promise<RunCommandResult> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const maxOutputBytes = options.maxOutputBytes ?? 4 * 1024 * 1024;

  return new Promise<RunCommandResult>((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawn(argv[0], argv.slice(1), {
        shell: false,
        cwd: options.cwd,
        env: { ...process.env, ...options.env },
        stdio: ['ignore', 'pipe', 'pipe']
      });
    } catch (error: any) {
      reject(new Error(`Não foi possível executar ${argv[0]}: ${error?.message || 'erro desconhecido'}`));
      return;
    }

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill('SIGKILL'); } catch { /* já encerrado */ }
      resolve({ code: null, stdout: drain(stdoutChunks), stderr: drain(stderrChunks), timedOut: true });
    }, timeoutMs);
    timer.unref?.();

    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.kill('SIGKILL'); } catch { /* já encerrado */ }
      const error = new Error('Operação cancelada.');
      error.name = 'AbortError';
      reject(error);
    };
    if (options.signal?.aborted) {
      onAbort();
      return;
    }
    options.signal?.addEventListener('abort', onAbort, { once: true });

    const collect = (chunks: Buffer[], counter: { value: number }) => (data: Buffer) => {
      if (settled) return;
      const remaining = maxOutputBytes - counter.value;
      if (remaining <= 0) return;
      const slice = data.subarray(0, remaining);
      chunks.push(Buffer.from(slice));
      counter.value += slice.byteLength;
    };

    const stdoutCounter = { value: 0 };
    const stderrCounter = { value: 0 };
    child.stdout?.on('data', collect(stdoutChunks, stdoutCounter));
    child.stderr?.on('data', collect(stderrChunks, stderrCounter));

    child.once('error', (error: any) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      reject(new Error(`Não foi possível executar ${argv[0]}: ${error?.message || 'erro desconhecido'}`));
    });

    child.once('close', code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      resolve({ code, stdout: drain(stdoutChunks), stderr: drain(stderrChunks), timedOut: false });
    });
  });
}

function drain(chunks: Buffer[]): string {
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Resolve o caminho de um binário: variável de ambiente primeiro, depois
 * o caminho padrão da imagem e por fim o PATH. Devolve o primeiro
 * candidato que existe (ou o nome simples, para o spawn resolver no PATH).
 */
export function resolveBin(envName: string, defaultPath: string, fallbackName: string): string {
  const fromEnv = process.env[envName]?.trim();
  if (fromEnv) return fromEnv;
  try {
    if (existsSync(defaultPath)) return defaultPath;
  } catch { /* ignora e usa o fallback */ }
  return fallbackName;
}
