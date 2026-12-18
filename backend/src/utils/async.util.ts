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
 */
export function hedgedFirstSuccessful<T>(
  primary: () => Promise<T>,
  secondary: () => Promise<T>,
  hedgeMs: number
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let secondaryStarted = false;
    let failures = 0;
    let primaryError: unknown;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (value: T) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(value);
    };
    const fail = (error: unknown, isPrimary: boolean) => {
      if (settled) return;
      if (isPrimary) primaryError = error;
      failures += 1;
      const expected = secondaryStarted ? 2 : 1;
      if (failures >= expected) {
        // Sem a alternativa em andamento, a falha da principal a
        // dispara na hora, sem esperar o prazo do hedge.
        if (!secondaryStarted) {
          startSecondary();
          return;
        }
        settled = true;
        if (timer) clearTimeout(timer);
        reject(primaryError ?? error);
      }
    };
    const startSecondary = () => {
      if (settled || secondaryStarted) return;
      secondaryStarted = true;
      if (timer) clearTimeout(timer);
      Promise.resolve()
        .then(secondary)
        .then(finish, error => fail(error, false));
    };

    timer = setTimeout(startSecondary, Math.max(0, hedgeMs));
    timer.unref?.();
    Promise.resolve()
      .then(primary)
      .then(finish, error => fail(error, true));
  });
}
