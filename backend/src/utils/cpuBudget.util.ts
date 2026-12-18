import { readFileSync } from 'fs';
import { availableParallelism } from 'os';

/**
 * CPU realmente disponível para o processo, não a do hospedeiro.
 *
 * Numa instância com fração de CPU (o plano atual tem 0,1), o
 * sistema operacional enxerga todos os núcleos do hospedeiro:
 * dimensionar threads e paralelismo por esse número faz cada
 * recurso abrir várias threads disputando a mesma cota pequena.
 * Medido com 1 núcleo pinado: decodificar um trecho de 25 s de
 * áudio levou 2,3 s com 1 thread do motor, 4,8 s com 2 e 6,8 s
 * com 4 — e 3 trechos em paralelo com 4 threads levaram 18,6 s
 * contra 7,1 s em série com 1 thread. Mais paralelismo que a cota
 * não acelera: multiplica troca de contexto e memória.
 *
 * A cota é lida do limite do contêiner (cgroup v2 `cpu.max`, v1
 * `cpu.cfs_quota_us`/`cpu.cfs_period_us`); sem limite declarado,
 * vale o paralelismo do sistema. ORBIT_CPU_BUDGET força um valor
 * (ex.: `0.5`, `2`) quando a hospedagem não expõe a cota.
 */

/** `cpu.max` do cgroup v2: "<quota> <period>" ou "max <period>". */
export function parseCpuMax(content: string): number | undefined {
  const [quotaRaw, periodRaw] = content.trim().split(/\s+/);
  if (!quotaRaw || quotaRaw === 'max') return undefined;
  const quota = Number(quotaRaw);
  const period = Number(periodRaw);
  if (!Number.isFinite(quota) || quota <= 0 || !Number.isFinite(period) || period <= 0) {
    return undefined;
  }
  return quota / period;
}

/** Cota do cgroup v1: quota -1 significa sem limite. */
export function parseCfsQuota(quotaRaw: string, periodRaw: string): number | undefined {
  const quota = Number(quotaRaw.trim());
  const period = Number(periodRaw.trim());
  if (!Number.isFinite(quota) || quota <= 0 || !Number.isFinite(period) || period <= 0) {
    return undefined;
  }
  return quota / period;
}

function readQuota(): number | undefined {
  const forced = Number(process.env.ORBIT_CPU_BUDGET);
  if (Number.isFinite(forced) && forced > 0) return forced;
  try {
    const parsed = parseCpuMax(readFileSync('/sys/fs/cgroup/cpu.max', 'utf8'));
    if (parsed) return parsed;
  } catch { /* sem cgroup v2 legível: tenta o v1 */ }
  try {
    return parseCfsQuota(
      readFileSync('/sys/fs/cgroup/cpu/cpu.cfs_quota_us', 'utf8'),
      readFileSync('/sys/fs/cgroup/cpu/cpu.cfs_period_us', 'utf8')
    );
  } catch {
    return undefined;
  }
}

let cachedEffective: number | undefined;

/** CPUs efetivas (fração quando há cota), lidas uma vez por processo. */
export function effectiveCpuCount(): number {
  if (cachedEffective === undefined) {
    const quota = readQuota();
    cachedEffective = quota && quota > 0
      ? quota
      : Math.max(1, availableParallelism());
  }
  return cachedEffective;
}

/**
 * Threads para um processo filho ou motor local: nunca mais que a
 * cota comporta. Em fração de CPU é 1 (medido: 1, 2 e 4 threads
 * empatam no tempo de um efeito de imagem em 1 núcleo, e 1 gasta
 * menos memória); em instância maior sobe junto com a cota.
 */
export function childThreadCount(max = 4): number {
  return Math.max(1, Math.min(max, Math.ceil(effectiveCpuCount())));
}

/** Quantos trechos CPU-bound decodificar ao mesmo tempo. */
export function parallelChunkCount(max = 3): number {
  return Math.max(1, Math.min(max, Math.ceil(effectiveCpuCount())));
}

let cachedNice: string | null | undefined;

/**
 * Processo filho pesado com prioridade baixa de CPU: quando ele
 * disputa a cota com o servidor, quem responde ao usuário ganha.
 * Medido em 1 núcleo com um conversor saturando: a latência de uma
 * tarefa leve caiu de ~42 ms para 17 ms (mediana) e o p95 de
 * ~125 ms para ~38 ms. Sem disputa, o filho usa a cota inteira do
 * mesmo jeito — prioridade só decide quem espera. Sem o utilitário
 * no ambiente, o comando roda como está.
 */
export function lowPriorityArgv(argv: string[]): string[] {
  if (cachedNice === undefined) {
    try {
      cachedNice = Bun.which('nice');
    } catch {
      cachedNice = null;
    }
  }
  return cachedNice ? [cachedNice, '-n', '10', ...argv] : argv;
}
