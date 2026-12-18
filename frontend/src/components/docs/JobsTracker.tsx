"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { apiFetch } from "@lib/auth/http";
import {
  isTerminalJobStatus,
  jobStatusLabel,
  jobTypeLabel,
  type JobView
} from "@lib/jobs";

/**
 * Acompanhamento persistente dos trabalhos do usuário.
 *
 * Vive no layout do painel, então navegar entre páginas não desmonta
 * o painel: a lista vem do servidor (GET /api/jobs, que não consome
 * cota) e continua sendo consultada enquanto houver trabalho ativo.
 * Trabalhos recém-terminados ficam visíveis até o usuário dispensar,
 * para o desfecho nunca sumir ao trocar de página. O resultado em si
 * abre na página de Trabalhos, que lista os mesmos trabalhos.
 */

const DISMISSED_KEY = "orbit.jobs.dismissed";
const RECENT_TERMINAL_MS = 30 * 60 * 1000;

function loadDismissed(): Set<string> {
  try {
    const raw = window.localStorage.getItem(DISMISSED_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return new Set(
      Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : []
    );
  } catch {
    return new Set();
  }
}

function saveDismissed(ids: Set<string>): void {
  try {
    window.localStorage.setItem(DISMISSED_KEY, JSON.stringify([...ids].slice(-50)));
  } catch {
    // Sem armazenamento, o painel só não lembra o que foi dispensado.
  }
}

function isRecent(job: JobView): boolean {
  const stamp = Date.parse(job.finishedAt ?? job.queuedAt);
  return Number.isFinite(stamp) && Date.now() - stamp < RECENT_TERMINAL_MS;
}

export default function JobsTracker() {
  const pathname = usePathname();
  const [jobs, setJobs] = useState<JobView[]>([]);
  const [dismissed, setDismissed] = useState<Set<string>>(() =>
    typeof window === "undefined" ? new Set() : loadDismissed()
  );
  const [expanded, setExpanded] = useState(true);
  const timerRef = useRef<number | null>(null);

  const load = useCallback(async (): Promise<JobView[]> => {
    try {
      const data = await apiFetch<{ jobs: JobView[] }>("/api/jobs?limit=20");
      setJobs(data.jobs);
      return data.jobs;
    } catch {
      // Sem sessão ou falha passageira: mantém o último estado conhecido.
      return [];
    }
  }, []);

  // Consulta inicial e a cada navegação: um trabalho criado em outra
  // página aparece aqui sem precisar recarregar.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load, pathname]);

  const visible = jobs.filter(
    (job) => !dismissed.has(job.id) && (!isTerminalJobStatus(job.status) || isRecent(job))
  );
  const hasActive = visible.some((job) => !isTerminalJobStatus(job.status));

  useEffect(() => {
    if (!hasActive) return;
    timerRef.current = window.setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, 3000);
    return () => {
      if (timerRef.current !== null) window.clearInterval(timerRef.current);
      timerRef.current = null;
    };
  }, [hasActive, load]);

  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState === "visible") void load();
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [load]);

  if (visible.length === 0) return null;

  const activeCount = visible.filter((job) => !isTerminalJobStatus(job.status)).length;

  function dismiss(job: JobView): void {
    setDismissed((current) => {
      const next = new Set(current);
      next.add(job.id);
      saveDismissed(next);
      return next;
    });
  }

  return (
    <section
      aria-label="Seus trabalhos"
      className="fixed bottom-4 right-4 z-40 w-[min(20rem,calc(100vw-2rem))] overflow-hidden rounded-2xl border border-white/[0.1] bg-[#151517]/95 shadow-2xl shadow-black/50 backdrop-blur"
    >
      <div className="flex items-center gap-2 px-4 py-3">
        {activeCount > 0 && (
          <span
            aria-hidden="true"
            className="h-4 w-4 shrink-0 animate-spin rounded-full border-2 border-violet-400/25 border-t-violet-300 motion-reduce:animate-none"
          />
        )}
        <h2 className="min-w-0 flex-1 truncate text-sm font-semibold text-zinc-100">
          Seus trabalhos
          {activeCount > 0 ? ` · ${activeCount} em andamento` : ""}
        </h2>
        <button
          type="button"
          onClick={() => setExpanded((value) => !value)}
          aria-expanded={expanded}
          className="rounded-lg border border-white/10 bg-white/[0.04] px-2.5 py-1 text-xs font-medium text-zinc-200 transition hover:bg-white/[0.08] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-300/60"
        >
          {expanded ? "Recolher" : "Expandir"}
        </button>
      </div>

      {expanded && (
        <ul className="max-h-64 divide-y divide-white/[0.06] overflow-y-auto border-t border-white/[0.06]">
          {visible.map((job) => {
            const active = !isTerminalJobStatus(job.status);
            return (
              <li key={job.id} className="px-4 py-3">
                <div className="flex items-start gap-2">
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium text-zinc-200">
                      {jobTypeLabel(job.type)} · {jobStatusLabel(job.status)}
                    </p>
                    <p className="mt-0.5 text-xs leading-relaxed text-zinc-500">
                      {job.status === "queued"
                        ? `Posição ${job.queuePosition ?? "—"} na fila`
                        : job.status === "running"
                          ? "Em execução no servidor"
                          : job.status === "succeeded"
                            ? "Resultado pronto na página de Trabalhos"
                            : job.status === "failed"
                              ? job.error?.message || "Este trabalho não foi concluído."
                              : job.status === "cancelled"
                                ? "Trabalho cancelado"
                                : "O resultado expirou"}
                    </p>
                  </div>
                  {!active && (
                    <button
                      type="button"
                      onClick={() => dismiss(job)}
                      aria-label={`Dispensar trabalho de ${jobTypeLabel(job.type)}`}
                      className="rounded-lg border border-white/10 bg-white/[0.04] px-2 py-1 text-xs text-zinc-300 transition hover:bg-white/[0.08] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-300/60"
                    >
                      Dispensar
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      <div className="border-t border-white/[0.06] px-4 py-2.5">
        <Link
          href="/app/doc/ferramentas/jobs"
          className="text-xs font-medium text-violet-200 transition hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-300/60"
        >
          Abrir Trabalhos para ver resultados
        </Link>
      </div>
    </section>
  );
}
