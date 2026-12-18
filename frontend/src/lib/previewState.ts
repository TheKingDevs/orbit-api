"use client";

import { useCallback, useSyncExternalStore } from "react";

/**
 * Estado da pré-visualização que sobrevive à navegação entre páginas
 * do painel.
 *
 * O painel de trabalhos vive no layout e a lista vem do servidor,
 * então trocar de página não o apaga. A prévia, ao contrário, morava
 * só no estado do componente: navegar desmontava a tela, a execução
 * em andamento sumia, o resultado se perdia e o formulário voltava
 * ao padrão sem aviso.
 *
 * Aqui o estado de cada prévia (formulário, execução e resultado)
 * fica num registro em memória fora do ciclo de vida do componente,
 * por recurso e tipo. A execução escreve neste registro mesmo com a
 * tela desmontada; ao voltar, a página lê o mesmo estado: formulário
 * como foi deixado, execução ainda em andamento ou resultado pronto.
 *
 * É memória da aba, de propósito: recarregar a página recomeça a
 * prévia, como qualquer formulário. Resultado com arquivo escolhido
 * ou endereço temporário de mídia não sobreviveria a um recarregamento
 * de qualquer forma, e nada disso vai para armazenamento persistente.
 */

interface Entry<T> {
  state: T;
  listeners: Set<() => void>;
  api?: PreviewEntry<T>;
}

const entries = new Map<string, Entry<unknown>>();
const serverSnapshots = new Map<string, unknown>();

/** Teto de prévias lembradas; a mais antiga sai, nunca uma em execução. */
const MAX_ENTRIES = 24;

function isRunning(state: unknown): boolean {
  if (state === null || typeof state !== "object") return false;
  const record = state as {
    loading?: unknown;
    started?: unknown;
    settled?: unknown;
  };
  // Prévia executando ou trabalho acompanhado ainda sem desfecho:
  // descartar o registro faria a tela recomeçar (e até recriar o
  // trabalho) ao voltar.
  return (
    record.loading === true ||
    (record.started === true && record.settled === false)
  );
}

function evictOldest(keepKey: string): void {
  while (entries.size > MAX_ENTRIES) {
    let evicted = false;
    for (const [key, entry] of entries) {
      if (key === keepKey || isRunning(entry.state)) continue;
      entries.delete(key);
      evicted = true;
      break;
    }
    if (!evicted) return;
  }
}

export interface PreviewEntry<T> {
  get: () => T;
  set: (patch: Partial<T> | ((current: T) => Partial<T>)) => void;
  subscribe: (listener: () => void) => () => void;
}

/**
 * Registro de uma prévia, criado uma vez por chave. Quem executa a
 * prévia guarda este objeto: escrever nele funciona com a tela
 * montada ou não, e é isso que faz a execução sobreviver à navegação.
 */
export function previewEntry<T extends object>(
  key: string,
  init: () => T
): PreviewEntry<T> {
  // No servidor não há prévia executada nem navegação: o registro é
  // descartável e nunca entra no mapa compartilhado do processo.
  if (typeof window === "undefined") {
    const state = init();
    return {
      get: () => state,
      set: () => undefined,
      subscribe: () => () => undefined
    };
  }
  let entry = entries.get(key) as Entry<T> | undefined;
  if (!entry) {
    entry = { state: init(), listeners: new Set() };
    entries.set(key, entry as Entry<unknown>);
    evictOldest(key);
  }
  const current = entry;
  // Mesmo objeto a cada chamada: quem assina o registro não
  // reassina a cada renderização.
  current.api ??= {
    get: () => current.state,
    set: (patch) => {
      const partial = typeof patch === "function" ? patch(current.state) : patch;
      current.state = { ...current.state, ...partial };
      for (const listener of current.listeners) listener();
    },
    subscribe: (listener) => {
      current.listeners.add(listener);
      return () => {
        current.listeners.delete(listener);
      };
    }
  };
  return current.api;
}

/** Estado guardado de uma prévia, sem criar registro novo. */
export function peekPreviewState<T>(key: string): T | null {
  const entry = entries.get(key);
  return entry ? (entry.state as T) : null;
}

/**
 * Como useState, mas o estado mora no registro da prévia: desmontar
 * e remontar a tela (navegar e voltar) mostra o mesmo formulário,
 * a mesma execução e o mesmo resultado.
 */
export function usePreviewState<T extends object>(
  key: string,
  init: () => T
): [T, PreviewEntry<T>["set"]] {
  const entry = previewEntry(key, init);
  const subscribe = useCallback(
    (listener: () => void) => entry.subscribe(listener),
    [entry]
  );
  const getSnapshot = useCallback(() => entry.get(), [entry]);
  // No servidor nada foi executado: o retrato inicial é o padrão do
  // formulário, guardado à parte para nunca vazar estado entre
  // requisições nem divergir na hidratação.
  const getServerSnapshot = useCallback(() => {
    if (!serverSnapshots.has(key)) {
      serverSnapshots.set(key, init());
    }
    return serverSnapshots.get(key) as T;
    // O padrão inicial é o da primeira montagem desta chave.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  const state = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
  return [state, entry.set];
}

/**
 * Últimos valores de formulário reportados por cada prévia, para o
 * exemplo de código já nascer acompanhando o formulário preservado
 * ao voltar para a página, sem piscar o exemplo do catálogo.
 */
const exampleValues = new Map<string, Record<string, string>>();

export function rememberExampleValues(
  key: string,
  values: Record<string, string>
): void {
  exampleValues.set(key, values);
}

export function recallExampleValues(
  key: string
): Record<string, string> | null {
  return exampleValues.get(key) ?? null;
}

/** Chave única de uma execução de trabalho criada a partir da prévia. */
let runnerSequence = 0;
export function nextRunnerKey(scope: string): string {
  runnerSequence += 1;
  return `${scope}:${Date.now()}:${runnerSequence}`;
}
