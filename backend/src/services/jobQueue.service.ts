import { createHash, randomUUID } from 'crypto';
import { RateLimitError } from '@errors/RateLimitError';

/**
 * Fila de trabalhos em memória com consulta de status real.
 *
 * Regras (sem exceção):
 * - Nenhum campo de progresso inventado: não existe `progress`, `percent`
 *   nem `eta` em nenhum lugar — só o estado real do trabalho, a posição
 *   real na fila e os instantes reais de criação, início e término.
 * - O dono é identificado pelo hash SHA-256 de um identificador do
 *   usuário (nunca a chave de API nem o id em si): consultar o trabalho
 *   de outro dono devolve 404, nunca 403, para não confirmar a
 *   existência dele. Como o dono não depende da chave, sessão e chave
 *   veem os mesmos trabalhos e a rotação de chave não os perde.
 * - O resultado fica disponível por 30 minutos após o término e depois
 *   expira; a limpeza periódica remove registros vencidos.
 */

export type JobType = 'image-generation' | 'download';
export type JobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'expired';

export interface JobExecutorContext {
  signal: AbortSignal;
}

export type JobExecutor = (context: JobExecutorContext) => Promise<unknown>;

export interface JobQueueConfig {
  concurrency: number;
  maxQueue: number;
  maxActivePerOwner: number;
  timeoutMs: number;
  resultTtlMs: number;
}

export interface JobErrorInfo {
  message: string;
  status?: number;
}

/** Visão pública de um trabalho: só dados reais, sem progresso inventado. */
export interface JobPublicView {
  id: string;
  type: JobType;
  status: JobStatus;
  /** Posição real (1 = próximo a executar) entre os trabalhos do tipo em andamento; null quando terminado. */
  queuePosition: number | null;
  queuedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  /** Só presente quando status = succeeded. */
  result?: unknown;
  /** Só presente quando status = failed. */
  error?: JobErrorInfo;
}

interface JobRecord {
  id: string;
  type: JobType;
  ownerKeyHash: string;
  status: JobStatus;
  queuedAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  result?: unknown;
  error?: JobErrorInfo;
  executor: JobExecutor;
  cancelRequested: boolean;
  abortController: AbortController;
}

const DEFAULT_CONFIGS: Record<JobType, JobQueueConfig> = {
  // Geração de imagem: 1 worker serializa as gerações e garante o
  // intervalo mínimo do nível gratuito sem corrida.
  'image-generation': {
    concurrency: 1,
    maxQueue: 10,
    maxActivePerOwner: 2,
    timeoutMs: 300_000,
    resultTtlMs: 30 * 60_000
  },
  // Downloads: até 3 em paralelo; o teto por dono evita que um usuário
  // monopolize os workers.
  download: {
    concurrency: 3,
    maxQueue: 20,
    maxActivePerOwner: 2,
    timeoutMs: 300_000,
    resultTtlMs: 30 * 60_000
  }
};

const SWEEP_INTERVAL_MS = 60_000;

/** Hash opaco do dono: SHA-256 do identificador informado (ex.: `user:<id>`). */
export function hashOwnerKey(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export class JobQueue {
  private readonly jobs = new Map<string, JobRecord>();
  private readonly pending: Record<JobType, JobRecord[]> = {
    'image-generation': [],
    download: []
  };
  private readonly running: Record<JobType, JobRecord[]> = {
    'image-generation': [],
    download: []
  };
  private readonly configs: Record<JobType, JobQueueConfig>;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;

  constructor(configOverrides?: Partial<Record<JobType, Partial<JobQueueConfig>>>) {
    this.configs = {
      'image-generation': { ...DEFAULT_CONFIGS['image-generation'], ...configOverrides?.['image-generation'] },
      download: { ...DEFAULT_CONFIGS.download, ...configOverrides?.download }
    };
    this.sweepTimer = setInterval(() => this.sweepNow(), SWEEP_INTERVAL_MS);
    this.sweepTimer.unref?.();
  }

  getConfig(type: JobType): JobQueueConfig {
    return this.configs[type];
  }

  /**
   * Verifica se um novo trabalho cabe na fila sem enfileirar nada.
   * 429 real quando a fila está cheia ou o dono já tem o máximo ativo.
   * Permite validar a capacidade antes de consumir cota do plano.
   */
  assertCanSubmit(type: JobType, ownerKeyHash: string): void {
    const config = this.configs[type];

    const activeForOwner = [...this.jobs.values()].filter(
      job => job.type === type && job.ownerKeyHash === ownerKeyHash && (job.status === 'queued' || job.status === 'running')
    ).length;
    if (activeForOwner >= config.maxActivePerOwner) {
      throw new RateLimitError(
        'Você já tem o máximo de trabalhos ativos deste tipo. Aguarde um terminar antes de enviar outro.',
        this.retryAfterSeconds(type)
      );
    }

    if (this.pending[type].length >= config.maxQueue) {
      throw new RateLimitError(
        'A fila deste recurso está cheia. Aguarde antes de enviar outro trabalho.',
        this.retryAfterSeconds(type)
      );
    }
  }

  /** Enfileira um trabalho. 429 real quando a fila está cheia ou o dono já tem o máximo ativo. */
  submit(type: JobType, ownerKeyHash: string, executor: JobExecutor): JobPublicView {
    this.assertCanSubmit(type, ownerKeyHash);
    const now = Date.now();

    const record: JobRecord = {
      id: randomUUID(),
      type,
      ownerKeyHash,
      status: 'queued',
      queuedAt: now,
      startedAt: null,
      finishedAt: null,
      executor,
      cancelRequested: false,
      abortController: new AbortController()
    };
    this.jobs.set(record.id, record);
    this.pending[type].push(record);
    this.pump(type);
    return this.toPublicView(record);
  }

  /** Devolve a visão pública do trabalho, ou undefined quando não existe ou o dono é outro. */
  get(id: string, ownerKeyHash: string): JobPublicView | undefined {
    const record = this.jobs.get(id);
    if (!record || record.ownerKeyHash !== ownerKeyHash) return undefined;
    this.expireIfDue(record);
    return this.toPublicView(record);
  }

  /**
   * Lista os trabalhos do dono, do mais recente para o mais antigo.
   * Trabalhos de outros donos nunca aparecem. O limite é validado pela
   * rota; aqui ele só recorta o resultado já filtrado.
   */
  list(ownerKeyHash: string, limit: number): JobPublicView[] {
    const own = [...this.jobs.values()]
      .map((record, index) => ({ record, index }))
      .filter(({ record }) => record.ownerKeyHash === ownerKeyHash);
    for (const { record } of own) this.expireIfDue(record);
    // Mais recente primeiro; o índice de inserção desempata trabalhos
    // criados no mesmo milissegundo.
    own.sort((a, b) => b.record.queuedAt - a.record.queuedAt || b.index - a.index);
    return own.slice(0, limit).map(({ record }) => this.toPublicView(record));
  }

  /** Cancela um trabalho na fila ou em execução. Devolve undefined quando não existe ou o dono é outro. */
  cancel(id: string, ownerKeyHash: string): JobPublicView | undefined {
    const record = this.jobs.get(id);
    if (!record || record.ownerKeyHash !== ownerKeyHash) return undefined;
    this.expireIfDue(record);
    if (record.status === 'queued') {
      this.pending[record.type] = this.pending[record.type].filter(job => job !== record);
      record.status = 'cancelled';
      record.finishedAt = Date.now();
      return this.toPublicView(record);
    }
    if (record.status === 'running') {
      record.cancelRequested = true;
      record.abortController.abort();
      return this.toPublicView(record);
    }
    return this.toPublicView(record);
  }

  /** Posição real do trabalho entre os do mesmo tipo em andamento (1 = próximo). Null quando terminado. */
  queuePosition(record: JobRecord): number | null {
    if (record.status === 'running') {
      return this.running[record.type].indexOf(record) + 1;
    }
    if (record.status === 'queued') {
      return this.running[record.type].length + this.pending[record.type].indexOf(record) + 1;
    }
    return null;
  }

  toPublicView(record: JobRecord): JobPublicView {
    const view: JobPublicView = {
      id: record.id,
      type: record.type,
      status: record.status,
      queuePosition: this.queuePosition(record),
      queuedAt: new Date(record.queuedAt).toISOString(),
      startedAt: record.startedAt === null ? null : new Date(record.startedAt).toISOString(),
      finishedAt: record.finishedAt === null ? null : new Date(record.finishedAt).toISOString()
    };
    if (record.status === 'succeeded') view.result = record.result;
    if (record.status === 'failed' && record.error) view.error = record.error;
    return view;
  }

  /** Remove registros terminados há mais que o TTL do resultado. */
  sweepNow(): void {
    const now = Date.now();
    for (const [id, record] of this.jobs) {
      const finished = record.status === 'succeeded' || record.status === 'failed' || record.status === 'cancelled' || record.status === 'expired';
      if (finished && record.finishedAt !== null && now - record.finishedAt > this.configs[record.type].resultTtlMs) {
        this.jobs.delete(id);
      }
    }
  }

  /** Limpa toda a fila (uso em testes). */
  resetForTests(): void {
    for (const record of this.jobs.values()) {
      if (record.status === 'running') record.abortController.abort();
    }
    this.jobs.clear();
    this.pending['image-generation'] = [];
    this.pending.download = [];
    this.running['image-generation'] = [];
    this.running.download = [];
  }

  stopSweepForTests(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }

  private retryAfterSeconds(type: JobType): number {
    // Tempo real até o trabalho em execução mais antigo atingir o teto;
    // 60s quando não há nada em execução (a fila cheia esvazia por aí).
    const oldest = this.running[type][0];
    if (oldest?.startedAt !== null && oldest?.startedAt !== undefined) {
      const remainingMs = oldest.startedAt + this.configs[type].timeoutMs - Date.now();
      return Math.min(300, Math.max(1, Math.ceil(remainingMs / 1000)));
    }
    return 60;
  }

  private expireIfDue(record: JobRecord): void {
    const finished = record.status === 'succeeded' || record.status === 'failed' || record.status === 'cancelled';
    if (finished && record.finishedAt !== null && Date.now() - record.finishedAt > this.configs[record.type].resultTtlMs) {
      record.status = 'expired';
      record.result = undefined;
      record.error = undefined;
    }
  }

  private pump(type: JobType): void {
    const config = this.configs[type];
    while (this.running[type].length < config.concurrency && this.pending[type].length > 0) {
      const record = this.pending[type].shift();
      if (!record || record.status !== 'queued') continue;
      record.status = 'running';
      record.startedAt = Date.now();
      this.running[type].push(record);
      void this.runRecord(record);
    }
  }

  private async runRecord(record: JobRecord): Promise<void> {
    const config = this.configs[record.type];
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => {
          record.abortController.abort();
          reject(new Error('JOB_TIMEOUT'));
        }, config.timeoutMs);
        timeout.unref?.();
      });
      const result = await Promise.race([record.executor({ signal: record.abortController.signal }), timeoutPromise]);
      if (record.cancelRequested) {
        record.status = 'cancelled';
      } else {
        record.status = 'succeeded';
        record.result = result;
      }
    } catch (error) {
      if (record.cancelRequested || (error instanceof Error && error.name === 'AbortError')) {
        record.status = 'cancelled';
      } else if (error instanceof Error && error.message === 'JOB_TIMEOUT') {
        record.status = 'failed';
        record.error = { message: 'O trabalho excedeu o tempo limite.', status: 504 };
      } else if (error && typeof error === 'object' && 'statusCode' in error && 'message' in error) {
        const appError = error as { statusCode: number; message: string };
        record.status = 'failed';
        // Mesma regra das respostas HTTP: erro 5xx não expõe detalhe
        // interno (URL de origem, mensagem do provedor, caminho).
        record.error = appError.statusCode >= 500
          ? { message: 'Ocorreu um erro temporário no serviço. Tente novamente mais tarde.', status: appError.statusCode }
          : { message: String(appError.message).slice(0, 500), status: appError.statusCode };
      } else {
        record.status = 'failed';
        record.error = { message: 'Falha ao executar o trabalho.' };
      }
    } finally {
      if (timeout) clearTimeout(timeout);
      record.finishedAt = Date.now();
      this.running[record.type] = this.running[record.type].filter(job => job !== record);
      this.pump(record.type);
    }
  }
}

/** Fila compartilhada do servidor. */
export const jobQueue = new JobQueue();
