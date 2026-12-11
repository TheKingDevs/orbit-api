/**
 * Semáforo simples com fila FIFO: limita quantas operações assíncronas
 * pesadas (processos locais, chamadas externas) rodam ao mesmo tempo.
 * `run` sempre libera o slot, inclusive quando a operação falha.
 */
export class Semaphore {
  private active = 0;
  private readonly queue: Array<() => void> = [];

  constructor(private readonly limit: number) {}

  get activeCount(): number {
    return this.active;
  }

  async acquire(): Promise<() => void> {
    if (this.active < this.limit) {
      this.active += 1;
      return this.releaseOnce();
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
