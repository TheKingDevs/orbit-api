import { createHash, randomUUID } from 'crypto';
import { RateLimitError } from '@errors/RateLimitError';
import { sanitizePublicErrorMessage } from '@utils/publicErrorMessage.util';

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

export type JobType = 'image-generation' | 'download' | 'transcription' | 'audio-summary';
export type JobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'expired';

export interface JobExecutorContext {
  signal: AbortSignal;
}

export type JobExecutor = (context: JobExecutorContext) => Promise<unknown>;

/**
 * Desfecho terminal de um trabalho, avisado uma única vez a quem
 * enviou — inclusive quando o prazo vence com o executor ainda
 * preso ou o cancelamento publica o estado antes de ele sair. É
 * por aqui que a cota cobrada na criação é estornada quando a
 * falha é do servidor/origem, sem depender de o executor terminar.
 */
export interface JobOutcome {
  status: 'succeeded' | 'failed' | 'cancelled';
  /** Status HTTP da falha, quando ela tem um (504 no prazo, por exemplo). */
  errorStatus?: number;
}

export type JobSettledCallback = (outcome: JobOutcome) => void;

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
  /** Posição real na fila (1 = próximo a executar); null quando executando ou terminado. */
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
  /** Limpeza quando o trabalho é descartado sem executar (cancelado na fila). */
  onDiscard?: () => void;
  onSettled?: JobSettledCallback;
  settledNotified: boolean;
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
    // Prazo máximo de um download: acima disso o trabalho falha com
    // erro de tempo limite em vez de ficar "running" sem fim.
    timeoutMs: 90_000,
    resultTtlMs: 30 * 60_000
  },
  // Transcrição: os trechos de um áudio já decodificam em paralelo no
  // motor; 1 worker evita empilhar conversões e arquivos em memória.
  // Áudio longo leva minutos em instância pequena — é trabalho por
  // natureza, com resposta 202 imediata e estado real na consulta.
  transcription: {
    concurrency: 1,
    maxQueue: 5,
    maxActivePerOwner: 2,
    timeoutMs: 600_000,
    resultTtlMs: 30 * 60_000
  },
  'audio-summary': {
    concurrency: 1,
    maxQueue: 5,
    maxActivePerOwner: 2,
    timeoutMs: 600_000,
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
    download: [],
    transcription: [],
    'audio-summary': []
  };
  private readonly running: Record<JobType, JobRecord[]> = {
    'image-generation': [],
    download: [],
    transcription: [],
    'audio-summary': []
  };
  private readonly configs: Record<JobType, JobQueueConfig>;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;

  constructor(configOverrides?: Partial<Record<JobType, Partial<JobQueueConfig>>>) {
    this.configs = {
      'image-generation': { ...DEFAULT_CONFIGS['image-generation'], ...configOverrides?.['image-generation'] },
      download: { ...DEFAULT_CONFIGS.download, ...configOverrides?.download },
      transcription: { ...DEFAULT_CONFIGS.transcription, ...configOverrides?.transcription },
      'audio-summary': { ...DEFAULT_CONFIGS['audio-summary'], ...configOverrides?.['audio-summary'] }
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
      job => job.type === type && job.ownerKeyHash === ownerKeyHash
        && (job.status === 'queued' || job.status === 'running' || this.running[type].includes(job))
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
  submit(
    type: JobType,
    ownerKeyHash: string,
    executor: JobExecutor,
    onDiscard?: () => void,
    onSettled?: JobSettledCallback
  ): JobPublicView {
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
      onDiscard,
      onSettled,
      settledNotified: false,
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
      record.onDiscard?.();
      this.notifySettled(record);
      return this.toPublicView(record);
    }
    if (record.status === 'running') {
      // A resposta do cancelamento reflete o estado real já: o
      // trabalho sai de execução agora (o executor recebe o aborto e
      // o resultado tardio dele é descartado em runRecord), em vez de
      // responder "running" e só mostrar "cancelled" na consulta
      // seguinte.
      record.cancelRequested = true;
      record.abortController.abort();
      record.status = 'cancelled';
      record.finishedAt = Date.now();
      this.notifySettled(record);
      // O slot de execução só é liberado quando o executor termina de
      // fato (runRecord): liberar já permitia empilhar trabalhos além
      // do teto de concorrência enquanto o cancelado ainda rodava.
      return this.toPublicView(record);
    }
    return this.toPublicView(record);
  }

  /** Posição real na fila (1 = próximo a executar). Null executando ou terminado. */
  queuePosition(record: JobRecord): number | null {
    if (record.status === 'queued') {
      return this.pending[record.type].indexOf(record) + 1;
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
    for (const record of this.jobs.values()) this.expireIfDue(record);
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
    for (const record of this.jobs.values()) {
      if (record.status === 'queued') record.onDiscard?.();
    }
    this.jobs.clear();
    this.pending['image-generation'] = [];
    this.pending.download = [];
    this.pending.transcription = [];
    this.pending['audio-summary'] = [];
    this.running['image-generation'] = [];
    this.running.download = [];
    this.running.transcription = [];
    this.running['audio-summary'] = [];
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
    // Garantia de prazo: trabalho em execução além do teto vira
    // failed na consulta, mesmo se o temporizador interno falhar —
    // nenhum trabalho fica "running" para sempre.
    if (
      record.status === 'running'
      && record.startedAt !== null
      && Date.now() - record.startedAt > this.configs[record.type].timeoutMs
    ) {
      record.cancelRequested = true;
      record.abortController.abort();
      record.status = 'failed';
      record.error = { message: 'O trabalho excedeu o tempo limite.', status: 504 };
      record.finishedAt = Date.now();
      this.notifySettled(record);
      // Idem ao cancelamento: o slot fica ocupado até o executor sair.
    }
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
    let timedOut = false;
    try {
      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => {
          timedOut = true;
          record.abortController.abort();
          reject(new Error('JOB_TIMEOUT'));
        }, config.timeoutMs);
        timeout.unref?.();
      });
      const result = await Promise.race([record.executor({ signal: record.abortController.signal }), timeoutPromise]);
      if (record.status !== 'running') {
        // Cancelado ou expirado enquanto executava: o estado já
        // publicado é o real e o resultado tardio é descartado.
      } else if (record.cancelRequested) {
        record.status = 'cancelled';
      } else {
        record.status = 'succeeded';
        record.result = result;
      }
    } catch (error) {
      if (record.status !== 'running') {
        // Idem: não sobrescreve cancelamento/prazo já publicados.
      } else if (timedOut || (error instanceof Error && error.message === 'JOB_TIMEOUT')) {
        record.status = 'failed';
        record.error = { message: 'O trabalho excedeu o tempo limite.', status: 504 };
      } else if (record.cancelRequested || (error instanceof Error && error.name === 'AbortError')) {
        record.status = 'cancelled';
      } else if (error && typeof error === 'object' && 'statusCode' in error && 'message' in error) {
        const appError = error as { statusCode: number; message: string };
        record.status = 'failed';
        // Mesma regra das respostas HTTP: a causa real e segura é
        // entregue (tempo limite, mídia indisponível); só detalhe
        // interno vira texto genérico, nunca mascarando a causa.
        const rawMessage = String(appError.message).slice(0, 500);
        record.error = {
          message: sanitizePublicErrorMessage(rawMessage),
          status: appError.statusCode
        };
      } else {
        record.status = 'failed';
        record.error = { message: 'Falha ao executar o trabalho.' };
      }
    } finally {
      if (timeout) clearTimeout(timeout);
      if (record.finishedAt === null) record.finishedAt = Date.now();
      this.notifySettled(record);
      const wasRunning = this.running[record.type].includes(record);
      this.running[record.type] = this.running[record.type].filter(job => job !== record);
      if (wasRunning) this.pump(record.type);
    }
  }

  /**
   * Avisa o desfecho terminal uma única vez, no primeiro estado
   * final publicado: sucesso, falha (com o status dela) ou
   * cancelamento. Resultado tardio do executor, expiração do TTL e
   * consultas seguintes não avisam de novo. O aviso não pode
   * derrubar a fila, então falha dele é contida aqui.
   */
  private notifySettled(record: JobRecord): void {
    if (record.settledNotified) return;
    if (
      record.status !== 'succeeded'
      && record.status !== 'failed'
      && record.status !== 'cancelled'
    ) {
      return;
    }
    record.settledNotified = true;
    try {
      record.onSettled?.({
        status: record.status,
        ...(record.status === 'failed' && record.error?.status !== undefined
          ? { errorStatus: record.error.status }
          : {})
      });
    } catch {
      // O estado do trabalho já é o real e continua publicado.
    }
  }
}

/** Fila compartilhada do servidor. */
export const jobQueue = new JobQueue();
