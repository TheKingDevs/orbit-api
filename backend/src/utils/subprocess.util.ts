import { spawn, type ChildProcess } from 'node:child_process';
import { lowPriorityArgv } from '@utils/cpuBudget.util';
import { existsSync } from 'node:fs';

/** Variáveis que um processo filho pode herdar: nunca segredos da API. */
const CHILD_ENV_ALLOWLIST = [
  'PATH', 'HOME', 'LANG', 'LC_ALL', 'TZ', 'TMPDIR',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY',
  'http_proxy', 'https_proxy', 'no_proxy',
  // Caminhos de CA do ambiente (não são segredos): sem eles, os
  // extratores em Python falham a verificação TLS em redes com CA
  // própria e repetem a tentativa até o limite, somando segundos.
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'REQUESTS_CA_BUNDLE',
  'CURL_CA_BUNDLE', 'GIT_SSL_CAINFO', 'NODE_EXTRA_CA_CERTS',
  'AWS_CA_BUNDLE', 'TESSDATA_PREFIX',
  'PYTHONDONTWRITEBYTECODE'
] as const;

/**
 * Ambiente mínimo para processos filhos (conversores, extratores, OCR):
 * eles processam conteúdo não confiável e não precisam — nem devem —
 * enxergar chaves, tokens ou a URI do banco do processo principal.
 */
export function childProcessEnv(extra: Record<string, string | undefined> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of CHILD_ENV_ALLOWLIST) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  for (const [name, value] of Object.entries(extra)) {
    if (value !== undefined) env[name] = value;
  }
  return env;
}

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
      const command = lowPriorityArgv(argv);
      child = spawn(command[0], command.slice(1), {
        shell: false,
        cwd: options.cwd,
        env: childProcessEnv(options.env),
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
