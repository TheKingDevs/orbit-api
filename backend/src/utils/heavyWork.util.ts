import { AsyncLocalStorage } from 'node:async_hooks';
import { DangerError } from '@errors/DangerError';

/**
 * Orçamento global de trabalho pesado, ponderado por pico de memória.
 *
 * Cada recurso tinha o próprio semáforo (canvas 4, ffmpeg 4, GIF 2,
 * sticker animado 2, OCR 2, extrações 3, transcrição 2...), mas a
 * soma de todos não tinha teto: numa instância de 512 MB, com o
 * processo já residente em ~240 MB ocioso (e ~390 MB depois que o
 * modelo de transcrição carrega), dois ou três recursos pesados ao mesmo tempo
 * estouravam a memória e o serviço reiniciava. Medido localmente: o
 * mix dos playgrounds (transcrição + 4 efeitos de imagem + 2
 * stickers animados + 4 cartões) passou de 1,7 GB de RSS somando
 * processo e filhos.
 *
 * Aqui o teto é um só, em unidades de peso aproximadas ao pico de
 * cada operação:
 * - peso 2 (exclusivo no orçamento padrão): processo local de mídia
 *   (ffmpeg/tesseract) ou decodificação grande — pico medido de
 *   50-160 MB por filho, conforme o tamanho da mídia;
 * - peso 1: trabalho longo mas com buffers em fluxo (transcrição,
 *   cujo modelo já está residente) ou extração de rede em processo
 *   filho leve, que pode dividir o orçamento com outro peso 1.
 *
 * Numa instância com fração de CPU, paralelismo pesado não ganha
 * velocidade — só multiplica memória disputando a mesma cota — então
 * serializar o pico não custa tempo de resposta no uso sequencial e
 * troca um reinício por uma fila curta no uso concorrente. Em
 * instância maior, HEAVY_WORK_BUDGET sobe o teto sem mudar código.
 *
 * A fila é FIFO estrita e limitada: pedido que não cabe espera na
 * ordem, e fila cheia responde 429 real em vez de acumular corpos de
 * requisição em memória atrás dos slots ocupados.
 */

export interface HeavyWorkBudget {
  run<T>(weight: number, task: () => Promise<T>): Promise<T>;
  readonly totalWeight: number;
  readonly activeWeight: number;
  readonly queuedCount: number;
}

interface QueuedWork {
  weight: number;
  grant: () => void;
}

export function createHeavyWorkBudget(totalWeight: number, maxQueue = 8): HeavyWorkBudget {
  const total = Math.max(1, Math.floor(totalWeight) || 1);
  let active = 0;
  const queue: QueuedWork[] = [];
  // Reentrância: trabalho pesado dentro de outro (ex.: um recurso que
  // chama o conversor de imagem) já está contado no peso de fora;
  // cobrar de novo travaria a fila esperando o próprio pai liberar.
  const inside = new AsyncLocalStorage<boolean>();

  const pump = (): void => {
    while (queue.length > 0 && active + queue[0].weight <= total) {
      const next = queue.shift()!;
      active += next.weight;
      next.grant();
    }
  };

  return {
    totalWeight: total,
    get activeWeight() {
      return active;
    },
    get queuedCount() {
      return queue.length;
    },
    async run<T>(weight: number, task: () => Promise<T>): Promise<T> {
      if (inside.getStore()) return task();
      const needed = Math.min(total, Math.max(1, Math.floor(weight) || 1));
      if (queue.length > 0 || active + needed > total) {
        if (queue.length >= maxQueue) {
          throw new DangerError('O serviço está ocupado. Tente novamente em instantes.', 429);
        }
        await new Promise<void>(grant => {
          queue.push({ weight: needed, grant });
        });
      } else {
        active += needed;
      }
      try {
        return await inside.run(true, task);
      } finally {
        active = Math.max(0, active - needed);
        pump();
      }
    }
  };
}

function configuredBudget(): number {
  const parsed = Number(process.env.HEAVY_WORK_BUDGET);
  return Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : 2;
}

/** Orçamento compartilhado do servidor (HEAVY_WORK_BUDGET, padrão 2). */
export const heavyWorkBudget = createHeavyWorkBudget(configuredBudget());

/** Executa trabalho pesado dentro do orçamento global. */
export function runHeavyWork<T>(weight: number, task: () => Promise<T>): Promise<T> {
  return heavyWorkBudget.run(weight, task);
}
