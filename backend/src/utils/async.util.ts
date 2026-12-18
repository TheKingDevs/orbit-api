/**
 * Resolve with the first successful task, or reject with the first task error
 * after every task has failed. Useful to race redundant upstream sources
 * without waiting for the slowest one when any of them already has an answer.
 */
export function firstSuccessful<T>(tasks: Array<() => Promise<T>>): Promise<T> {
  if (tasks.length === 0) {
    return Promise.reject(new Error('Nenhuma operação disponível.'));
  }

  return new Promise<T>((resolve, reject) => {
    const errors: unknown[] = new Array(tasks.length);
    let remaining = tasks.length;

    tasks.forEach((task, index) => {
      Promise.resolve()
        .then(task)
        .then(resolve, error => {
          errors[index] = error;
          remaining -= 1;

          if (remaining === 0) {
            reject(errors[0] ?? errors.find(value => value !== undefined));
          }
        });
    });
  });
}

/**
 * Fonte principal primeiro; a alternativa só entra se a principal
 * falhar ou passar do prazo curto (hedge). Disparar as duas sempre
 * gastava a fonte alternativa mesmo com a principal respondendo em
 * menos de um segundo (ou vindo do cache); esperar a principal
 * falhar por completo empilhava o timeout dela antes de a
 * alternativa começar. Vence a primeira resposta válida.
 *
 * Com `isSufficient`, resposta válida mas curta (ex.: lista menor
 * que o limite pedido) não vence sozinha: ela fica de reserva
 * enquanto a outra fonte tenta completar, e só é entregue se a
 * outra falhar ou também voltar curta — nesse caso, a da principal
 * tem preferência. Era a lista curta da alternativa vencendo a
 * corrida que cortava a busca no tamanho dela.
 */
export function hedgedFirstSuccessful<T>(
  primary: () => Promise<T>,
  secondary: () => Promise<T>,
  hedgeMs: number,
  isSufficient: (value: T) => boolean = () => true
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let secondaryStarted = false;
    let primaryDone = false;
    let secondaryDone = false;
    let primaryError: unknown;
    let primaryFallback: { value: T } | undefined;
    let secondaryFallback: { value: T } | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (value: T) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(value);
    };
    const settleIfBothDone = () => {
      if (settled || !primaryDone || !secondaryDone) return;
      const fallback = primaryFallback ?? secondaryFallback;
      if (fallback) {
        finish(fallback.value);
        return;
      }
      settled = true;
      if (timer) clearTimeout(timer);
      reject(primaryError ?? new Error('Nenhuma operação disponível.'));
    };
    const succeed = (value: T, isPrimary: boolean) => {
      if (settled) return;
      if (isPrimary) primaryDone = true;
      else secondaryDone = true;
      if (isSufficient(value)) {
        finish(value);
        return;
      }
      if (isPrimary) primaryFallback = { value };
      else secondaryFallback = { value };
      // Principal curta sem alternativa em andamento: dispara a
      // alternativa na hora, sem esperar o prazo do hedge.
      if (isPrimary && !secondaryStarted) startSecondary();
      settleIfBothDone();
    };
    const fail = (error: unknown, isPrimary: boolean) => {
      if (settled) return;
      if (isPrimary) {
        primaryDone = true;
        primaryError = error;
        // Sem a alternativa em andamento, a falha da principal a
        // dispara na hora, sem esperar o prazo do hedge.
        if (!secondaryStarted) {
          startSecondary();
          return;
        }
      } else {
        secondaryDone = true;
      }
      settleIfBothDone();
    };
    const startSecondary = () => {
      if (settled || secondaryStarted) return;
      secondaryStarted = true;
      if (timer) clearTimeout(timer);
      Promise.resolve()
        .then(secondary)
        .then(value => succeed(value, false), error => fail(error, false));
    };

    timer = setTimeout(startSecondary, Math.max(0, hedgeMs));
    timer.unref?.();
    Promise.resolve()
      .then(primary)
      .then(value => succeed(value, true), error => fail(error, true));
  });
}
