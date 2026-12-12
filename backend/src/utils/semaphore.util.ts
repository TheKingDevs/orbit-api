/**
 * Semáforo simples com fila FIFO: limita quantas operações assíncronas
 * pesadas (processos locais, chamadas externas) rodam ao mesmo tempo.
 * `run` sempre libera o slot, inclusive quando a operação falha.
 */
import { DangerError } from '@errors/DangerError';

export class Semaphore {
  private active = 0;
  private readonly queue: Array<() => void> = [];
  private readonly maxQueue: number;

  constructor(private readonly limit: number, maxQueue?: number) {
    // Fila limitada: sem teto, pedidos pesados (com o corpo já em
    // memória) acumulam sem limite atrás dos slots ocupados.
    this.maxQueue = maxQueue ?? Math.max(8, limit * 8);
  }

  get activeCount(): number {
    return this.active;
  }

  async acquire(): Promise<() => void> {
    if (this.active < this.limit) {
      this.active += 1;
      return this.releaseOnce();
    }

    if (this.queue.length >= this.maxQueue) {
      throw new DangerError('O serviço está ocupado. Tente novamente em instantes.', 429);
    }
    await new Promise<void>(resolve => {
      this.queue.push(resolve);
    });

    this.active += 1;
    return this.releaseOnce();
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    const release = await this.acquire();
    try {
      return await task();
    } finally {
      release();
    }
  }

  private releaseOnce(): () => void {
    let released = false;

    return () => {
      if (released) return;
      released = true;
      this.active = Math.max(0, this.active - 1);
      const next = this.queue.shift();
      if (next) next();
    };
  }
}
