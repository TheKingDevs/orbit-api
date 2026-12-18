"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { apiFetch, ApiError } from "@lib/auth/http";
import { Icon } from "@components/dashboard/icons";
import {
  nextRunnerKey,
  previewEntry,
  rememberExampleValues,
  usePreviewState
} from "@lib/previewState";
import {
  buildDownloadJobPayload,
  buildImageJobPayload,
  isTerminalJobStatus,
  jobPlatform,
  jobPollDelayMs,
  jobStatusLabel,
  jobTypeLabel,
  JOB_PLATFORMS,
  type JobView
} from "@lib/jobs";

/**
 * Playground de trabalhos: criar, acompanhar o estado real, cancelar e
 * listar. Só criar consome cota; a consulta de estado, a lista e o
 * cancelamento não consomem. Nenhum progresso inventado: a tela mostra
 * o estado real, a posição real na fila e os segundos decorridos.
 */

const inputClass =
  "h-11 w-full rounded-xl border border-white/[0.08] bg-[#0c0c0e] px-3 text-sm text-white outline-none transition placeholder:text-zinc-600 focus:border-white/20";
const labelClass = "mb-1.5 block text-xs font-medium text-zinc-500";
const primaryButtonClass =
  "flex h-10 items-center justify-center rounded-xl border border-violet-400/20 bg-violet-400/[0.08] px-4 text-sm font-semibold text-violet-200 transition hover:bg-violet-400/15 hover:text-white disabled:cursor-not-allowed disabled:opacity-40";
const secondaryButtonClass =
  "inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/[0.04] px-3 py-1.5 text-xs font-medium text-zinc-200 transition hover:bg-white/[0.08] disabled:cursor-not-allowed disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-300/60";

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof ApiError
    ? error.message
    : error instanceof Error && error.message
      ? error.message
      : fallback;
}

/** Espera que pode ser interrompida ao sair da tela ou cancelar. */
function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new DOMException("Abortado", "AbortError"));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    function onAbort(): void {
      clearTimeout(timer);
      reject(new DOMException("Abortado", "AbortError"));
    }
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export type JobResultRenderer = (job: JobView) => ReactNode;

interface JobRunnerProps {
  /**
   * Identidade deste acompanhamento no registro da prévia. É ela que
   * faz sair da página e voltar mostrar o mesmo trabalho, sem criar
   * outro (criar consome request).
   */
  storeKey: string;
  /** Corpo de criação (JSON ou upload). Ausente quando só acompanha um trabalho existente. */
  payload?: Record<string, unknown> | FormData;
  /** Trabalho existente para acompanhar, sem criar (não consome cota). */
  jobId?: string;
  renderResult: JobResultRenderer;
  onCreated?: (job: JobView) => void;
  onSettled?: (job: JobView) => void;
}

interface JobRunnerState {
  job: JobView | null;
  error: string | null;
  cancelling: boolean;
  startedAt: number;
  /** Criação/consulta já disparada: remontar nunca dispara de novo. */
  started: boolean;
  settled: boolean;
}

/** Controles fora do estado exibido, alcançáveis após navegar e voltar. */
const runnerControls = new Map<
  string,
  {
    controller: AbortController | null;
    onCreated?: (job: JobView) => void;
    onSettled?: (job: JobView) => void;
  }
>();

function runnerControl(storeKey: string) {
  let control = runnerControls.get(storeKey);
  if (!control) {
    control = { controller: null };
    runnerControls.set(storeKey, control);
  }
  return control;
}

/**
 * Cria (ou acompanha) um trabalho e consulta o estado real até terminar.
 * O acompanhamento mora no registro da prévia: sair da página não
 * interrompe a consulta nem perde o desfecho, e voltar mostra o mesmo
 * trabalho — nunca cria outro. O painel de trabalhos no layout segue
 * mostrando o andamento em qualquer página.
 */
export function JobRunner({ storeKey, payload, jobId, renderResult, onCreated, onSettled }: JobRunnerProps) {
  const entry = previewEntry<JobRunnerState>(`job-runner:${storeKey}`, () => ({
    job: null,
    error: null,
    cancelling: false,
    startedAt: 0,
    started: false,
    settled: false
  }));
  const [state, update] = usePreviewState<JobRunnerState>(
    `job-runner:${storeKey}`,
    () => entry.get()
  );
  const { job, error, cancelling } = state;
  const setJob = (job: JobView | null) => update({ job });
  const setError = (error: string | null) => update({ error });

  useEffect(() => {
    const control = runnerControl(storeKey);
    control.onCreated = onCreated;
    control.onSettled = onSettled;
  });

  useEffect(() => {
    if (entry.get().started) return;
    update({ started: true, startedAt: Date.now() });
    const control = runnerControl(storeKey);
    const controller = new AbortController();
    control.controller = controller;
    const startedAt = entry.get().startedAt;

    async function run(): Promise<void> {
      let current: JobView;
      if (payload) {
        const submitted = await apiFetch<{ job: JobView }>("/api/jobs", {
          method: "POST",
          ...(payload instanceof FormData
            ? { body: payload }
            : {
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(payload)
              }),
          signal: controller.signal
        });
        current = submitted.job;
        control.onCreated?.(current);
      } else if (jobId) {
        const data = await apiFetch<{ job: JobView }>(`/api/jobs/${jobId}`, {
          signal: controller.signal
        });
        current = data.job;
      } else {
        return;
      }
      setJob(current);

      let pollFailures = 0;
      while (!isTerminalJobStatus(current.status)) {
        await abortableSleep(jobPollDelayMs(Date.now() - startedAt), controller.signal);
        try {
          const data = await apiFetch<{ job: JobView }>(`/api/jobs/${current.id}`, {
            signal: controller.signal
          });
          current = data.job;
          pollFailures = 0;
          setJob(current);
        } catch (pollError) {
          if (controller.signal.aborted) throw pollError;
          pollFailures += 1;
          if (pollFailures >= 5) throw pollError;
          // Falha passageira de consulta: tenta de novo no próximo ciclo.
        }
      }
      if (!entry.get().settled) {
        update({ settled: true });
        control.onSettled?.(current);
      }
    }

    run().catch((runError: unknown) => {
      if (!controller.signal.aborted) {
        setError(errorMessage(runError, "Não foi possível acompanhar o trabalho."));
      }
    });
    // A chave do registro define este acompanhamento; remontar retoma
    // o mesmo, sem disparar criação nem consulta novas.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storeKey]);

  // Segundos decorridos calculados do envio, com tique só enquanto
  // a tela está montada e o trabalho ativo. Voltar para a página
  // recalcula do instante do envio, sem reiniciar o contador.
  const [elapsedSec, setElapsedSec] = useState(0);
  const activeJob = job !== null && !isTerminalJobStatus(job.status);
  const startedAt = state.startedAt;
  useEffect(() => {
    const tick = () =>
      setElapsedSec(
        startedAt > 0 ? Math.max(0, Math.floor((Date.now() - startedAt) / 1000)) : 0
      );
    tick();
    if (!activeJob) return;
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [activeJob, startedAt]);

  async function cancel(): Promise<void> {
    if (!job || cancelling) return;
    update({ cancelling: true });
    try {
      const data = await apiFetch<{ job: JobView }>(`/api/jobs/${job.id}`, {
        method: "DELETE"
      });
      setJob(data.job);
      if (!entry.get().settled) {
        update({ settled: true });
        runnerControl(storeKey).onSettled?.(data.job);
      }
      runnerControl(storeKey).controller?.abort();
    } catch (cancelError) {
      setError(errorMessage(cancelError, "Não foi possível cancelar o trabalho."));
    } finally {
      update({ cancelling: false });
    }
  }

  if (error && !job) {
    return (
      <div role="alert" className="rounded-xl border border-red-400/20 bg-red-400/[0.06] px-4 py-3 text-xs leading-relaxed text-red-200">
        {error}
      </div>
    );
  }

  if (!job) {
    return (
      <div role="status" className="flex items-center gap-3 rounded-xl border border-white/[0.07] bg-white/[0.02] px-4 py-4">
        <span aria-hidden="true" className="h-5 w-5 shrink-0 animate-spin rounded-full border-2 border-violet-400/25 border-t-violet-300 motion-reduce:animate-none" />
        <p className="text-sm text-zinc-300">{payload ? "Criando o trabalho..." : "Consultando o trabalho..."}</p>
      </div>
    );
  }

  const active = !isTerminalJobStatus(job.status);

  return (
    <div className="space-y-3">
      <div aria-live="polite" className="flex min-w-0 items-center gap-3 rounded-xl border border-white/[0.07] bg-white/[0.02] px-4 py-4">
        {active && (
          <span aria-hidden="true" className="h-5 w-5 shrink-0 animate-spin rounded-full border-2 border-violet-400/25 border-t-violet-300 motion-reduce:animate-none" />
        )}
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium text-zinc-200">
            {jobTypeLabel(job.type)} · {jobStatusLabel(job.status)}
          </p>
          <p className="mt-0.5 text-xs leading-relaxed text-zinc-500">
            {job.status === "queued"
              ? `Posição ${job.queuePosition ?? "—"} na fila · aguardando há ${elapsedSec}s`
              : job.status === "running"
                ? `Em execução há ${elapsedSec}s. Você pode sair desta tela e voltar pela lista de trabalhos.`
                : job.status === "succeeded"
                  ? "Resultado pronto abaixo."
                  : job.status === "cancelled"
                    ? "Este trabalho foi cancelado."
                    : job.status === "expired"
                      ? "O resultado expirou. Crie o trabalho de novo se ainda precisar."
                      : "Este trabalho não foi concluído."}
          </p>
        </div>
        {active && (
          <button type="button" onClick={() => void cancel()} disabled={cancelling} className={secondaryButtonClass}>
            {cancelling ? "Cancelando..." : "Cancelar"}
          </button>
        )}
      </div>

      {error && (
        <div role="alert" className="rounded-xl border border-red-400/20 bg-red-400/[0.06] px-4 py-3 text-xs leading-relaxed text-red-200">
          {error}
        </div>
      )}

      {job.status === "failed" && (
        <div role="alert" className="rounded-xl border border-red-400/20 bg-red-400/[0.06] px-4 py-3 text-xs leading-relaxed text-red-200">
          {job.error?.message || "O trabalho falhou. Tente novamente mais tarde."}
        </div>
      )}

      {job.status === "succeeded" && renderResult(job)}
    </div>
  );
}

function statusChipClass(status: string): string {
  switch (status) {
    case "succeeded":
      return "border-emerald-400/20 bg-emerald-400/[0.08] text-emerald-200";
    case "failed":
    case "expired":
      return "border-red-400/20 bg-red-400/[0.08] text-red-200";
    case "cancelled":
      return "border-white/10 bg-white/[0.04] text-zinc-400";
    default:
      return "border-violet-400/20 bg-violet-400/[0.08] text-violet-200";
  }
}

function formatJobTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString("pt-BR", {
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit"
  });
}

type JobKind = "image" | "download" | "transcription" | "audio-summary";

const MEDIA_TYPE_LABELS: Record<string, string> = {
  auto: "Automático",
  video: "Vídeo",
  image: "Imagem",
  album: "Álbum",
  gif: "GIF"
};

interface JobsPlaygroundState {
  kind: JobKind;
  image: { prompt: string; width: string; height: string; seed: string; model: string };
  download: {
    platform: string;
    variant: string;
    url: string;
    name: string;
    mediaType: string;
    quality: string;
  };
  audio: { language: string; style: string; length: string };
  audioFile: File | null;
  formError: string | null;
  runner: {
    key: string;
    payload?: Record<string, unknown> | FormData;
    jobId?: string;
  } | null;
}

export default function JobsPlayground({
  stateKey,
  renderResult,
  onValuesChange
}: {
  /** Chave do registro da prévia desta página. */
  stateKey: string;
  renderResult: JobResultRenderer;
  /** Estado atual dos campos, para o exemplo de código acompanhar. */
  onValuesChange?: (values: Record<string, string>) => void;
}) {
  // Formulário e acompanhamento no registro da prévia: navegar para
  // outra página e voltar mantém os campos e o trabalho em andamento
  // ou concluído, sem recriar nada. A lista abaixo vem do servidor a
  // cada abertura, como o painel de trabalhos.
  const [form, updateForm] = usePreviewState<JobsPlaygroundState>(
    `${stateKey}:jobs-playground`,
    () => ({
      kind: "image",
      image: {
        prompt: "Uma raposa em uma floresta iluminada por vaga-lumes, ilustração digital",
        width: "1024",
        height: "1024",
        seed: "",
        model: ""
      },
      download: {
        platform: "play_audio",
        variant: "",
        url: "",
        name: "Shape of You",
        mediaType: "",
        quality: ""
      },
      audio: { language: "auto", style: "paragraph", length: "medium" },
      audioFile: null,
      formError: null,
      runner: null
    })
  );
  const { kind, image, download, audio, audioFile, formError, runner } = form;
  const setKind = (kind: JobKind) => updateForm({ kind });
  const setImage = (image: JobsPlaygroundState["image"]) => updateForm({ image });
  const setDownload = (download: JobsPlaygroundState["download"]) =>
    updateForm({ download });
  const setAudio = (audio: JobsPlaygroundState["audio"]) => updateForm({ audio });
  const setAudioFile = (audioFile: File | null) => updateForm({ audioFile });
  const setFormError = (formError: string | null) => updateForm({ formError });
  const setRunner = (runner: JobsPlaygroundState["runner"]) => updateForm({ runner });
  const [jobs, setJobs] = useState<JobView[] | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [listLoading, setListLoading] = useState(true);

  const platform = jobPlatform(download.platform);

  const onValuesChangeRef = useRef(onValuesChange);
  useEffect(() => {
    onValuesChangeRef.current = onValuesChange;
  });
  useEffect(() => {
    const platformCode =
      platform?.variants
        ? download.variant || platform.variants[0].value
        : download.platform;
    const reported = {
      kind,
      prompt: image.prompt,
      width: image.width,
      height: image.height,
      seed: image.seed,
      model: image.model,
      platform: platformCode,
      url: download.url,
      name: download.name,
      mediaType: download.mediaType,
      quality: download.quality,
      language: audio.language,
      style: audio.style,
      length: audio.length
    };
    rememberExampleValues(stateKey, reported);
    onValuesChangeRef.current?.(reported);
  }, [kind, image, download, audio, platform, stateKey]);

  const loadJobs = useCallback(async (initial = false): Promise<void> => {
    if (!initial) setListLoading(true);
    try {
      const data = await apiFetch<{ jobs: JobView[] }>("/api/jobs?limit=20");
      setJobs(data.jobs);
      setListError(null);
    } catch (loadError) {
      setListError(errorMessage(loadError, "Não foi possível listar seus trabalhos."));
    } finally {
      setListLoading(false);
    }
  }, []);

  useEffect(() => {
    // Lista inicial dos trabalhos do usuário ao abrir o playground.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void loadJobs(true);
  }, [loadJobs]);

  // Lista sincronizada com o estado real: enquanto houver trabalho
  // ativo nela, consulta de novo a cada poucos segundos (listar não
  // consome cota) e ao voltar para a página. Sem isso a lista ficava
  // dizendo "Em execução" com o resultado já pronto.
  const hasActiveJob = (jobs ?? []).some((job) => !isTerminalJobStatus(job.status));
  useEffect(() => {
    if (!hasActiveJob) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void loadJobs(true);
    }, 3000);
    return () => window.clearInterval(timer);
  }, [hasActiveJob, loadJobs]);

  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState === "visible") void loadJobs(true);
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [loadJobs]);

  /** Estado real vindo do acompanhamento entra na lista na hora. */
  function mergeJob(job: JobView): void {
    setJobs((current) => {
      if (!current) return [job];
      return current.some((entry) => entry.id === job.id)
        ? current.map((entry) => (entry.id === job.id ? { ...entry, ...job } : entry))
        : [job, ...current];
    });
  }

  function submit(event: React.FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (kind === "transcription" || kind === "audio-summary") {
      if (!audioFile) {
        setFormError("Escolha o arquivo de áudio ou vídeo para enviar.");
        return;
      }
      if (audioFile.size > 50 * 1024 * 1024) {
        setFormError("O arquivo deve ter no máximo 50 MB.");
        return;
      }
      const formData = new FormData();
      formData.append("type", kind);
      formData.append("file", audioFile);
      formData.append("language", audio.language);
      if (kind === "audio-summary") {
        formData.append("style", audio.style);
        formData.append("length", audio.length);
      }
      setFormError(null);
      setRunner({ key: nextRunnerKey(stateKey), payload: formData });
      return;
    }
    const built =
      kind === "image" ? buildImageJobPayload(image) : buildDownloadJobPayload(download);
    if ("error" in built) {
      setFormError(built.error);
      return;
    }
    setFormError(null);
    setRunner({ key: nextRunnerKey(stateKey), payload: built.payload });
  }

  function attach(job: JobView): void {
    setFormError(null);
    setRunner({ key: nextRunnerKey(stateKey), jobId: job.id });
  }

  async function cancelFromList(job: JobView): Promise<void> {
    try {
      await apiFetch(`/api/jobs/${job.id}`, { method: "DELETE" });
      await loadJobs();
    } catch (cancelError) {
      setListError(errorMessage(cancelError, "Não foi possível cancelar o trabalho."));
    }
  }

  return (
    <div className="mt-7">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="flex items-center gap-2 text-sm font-semibold text-zinc-200">
            <Icon name="tools" className="h-4 w-4 text-violet-300" />
            Criar trabalho
          </h2>
          <p className="mt-1 text-xs leading-relaxed text-zinc-500">
            Só criar consome 1 request. Acompanhar, listar e cancelar não consomem.
          </p>
        </div>
        <span className="rounded-full border border-amber-400/20 bg-amber-400/[0.08] px-2.5 py-1 text-[10px] font-semibold uppercase tracking-[0.12em] text-amber-200">
          Criar consome 1 request
        </span>
      </div>

      <div className="mt-4 flex flex-wrap gap-1 rounded-lg border border-white/[0.07] bg-[#0c0c0e] p-1 sm:inline-flex" role="tablist" aria-label="Tipo do trabalho">
        {(
          [
            { value: "image", label: "Imagem" },
            { value: "download", label: "Download" },
            { value: "transcription", label: "Transcrição" },
            { value: "audio-summary", label: "Resumo de áudio" }
          ] as { value: JobKind; label: string }[]
        ).map((tab) => (
          <button
            key={tab.value}
            type="button"
            role="tab"
            aria-selected={kind === tab.value}
            onClick={() => { setKind(tab.value); setFormError(null); }}
            className={`h-8 rounded-md px-4 text-sm font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-300/60 ${
              kind === tab.value
                ? "bg-violet-400/20 text-violet-100"
                : "text-zinc-500 hover:text-violet-200"
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      <form onSubmit={submit} className="mt-4 space-y-3">
        {kind === "transcription" || kind === "audio-summary" ? (
          <>
            <div className="rounded-xl border border-white/[0.08] bg-[#0c0c0e] p-3 space-y-2">
              <div className="flex items-center justify-between gap-3">
                <span className="text-xs font-medium text-zinc-400">Arquivo de áudio ou vídeo (máx. 50 MB)</span>
                <span className="text-[11px] text-zinc-500 truncate max-w-[200px]">{audioFile ? audioFile.name : "Nenhum selecionado"}</span>
              </div>
              <input type="file" accept="audio/*,video/*" onChange={(event) => setAudioFile(event.target.files?.[0] ?? null)} className="block w-full text-xs text-zinc-400 file:mr-3 file:py-1.5 file:px-3 file:rounded-lg file:border file:border-white/10 file:bg-white/[0.04] file:text-xs file:font-semibold file:text-zinc-200 file:cursor-pointer hover:file:bg-white/[0.08]" />
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="block">
                <span className={labelClass}>Idioma do áudio</span>
                <select value={audio.language} onChange={(event) => setAudio({ ...audio, language: event.target.value })} className={inputClass}>
                  <option value="auto">Automático</option>
                  <option value="pt">Português</option>
                  <option value="en">Inglês</option>
                </select>
              </label>
              {kind === "audio-summary" && (
                <>
                  <label className="block">
                    <span className={labelClass}>Formato do resumo</span>
                    <select value={audio.style} onChange={(event) => setAudio({ ...audio, style: event.target.value })} className={inputClass}>
                      <option value="paragraph">Parágrafo</option>
                      <option value="bullets">Tópicos</option>
                    </select>
                  </label>
                  <label className="block">
                    <span className={labelClass}>Tamanho do resumo</span>
                    <select value={audio.length} onChange={(event) => setAudio({ ...audio, length: event.target.value })} className={inputClass}>
                      <option value="short">Curto</option>
                      <option value="medium">Médio</option>
                      <option value="detailed">Detalhado</option>
                    </select>
                  </label>
                </>
              )}
            </div>
          </>
        ) : kind === "image" ? (
          <>
            <label className="block">
              <span className={labelClass}>Descrição da imagem</span>
              <input
                type="text"
                value={image.prompt}
                onChange={(event) => setImage({ ...image, prompt: event.target.value })}
                placeholder="Uma cidade futurista ao pôr do sol, arte digital"
                autoComplete="off"
                maxLength={2000}
                className={inputClass}
              />
            </label>
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="block">
                <span className={labelClass}>Largura (64–2048)</span>
                <input
                  type="number"
                  min={64}
                  max={2048}
                  value={image.width}
                  onChange={(event) => setImage({ ...image, width: event.target.value })}
                  placeholder="1024"
                  autoComplete="off"
                  className={inputClass}
                />
              </label>
              <label className="block">
                <span className={labelClass}>Altura (64–2048)</span>
                <input
                  type="number"
                  min={64}
                  max={2048}
                  value={image.height}
                  onChange={(event) => setImage({ ...image, height: event.target.value })}
                  placeholder="1024"
                  autoComplete="off"
                  className={inputClass}
                />
              </label>
              <label className="block">
                <span className={labelClass}>Semente (opcional)</span>
                <input
                  type="number"
                  min={0}
                  value={image.seed}
                  onChange={(event) => setImage({ ...image, seed: event.target.value })}
                  placeholder="42"
                  autoComplete="off"
                  className={inputClass}
                />
              </label>
              <label className="block">
                <span className={labelClass}>Modelo (opcional)</span>
                <select
                  value={image.model}
                  onChange={(event) => setImage({ ...image, model: event.target.value })}
                  className={inputClass}
                >
                  <option value="">Padrão</option>
                  <option value="flux">flux (mais qualidade)</option>
                  <option value="turbo">turbo (mais rápido)</option>
                </select>
              </label>
            </div>
          </>
        ) : (
          <>
            <label className="block">
              <span className={labelClass}>Plataforma</span>
              <select
                value={download.platform}
                onChange={(event) => {
                  // Trocar de plataforma limpa link, nome e qualidade
                  // da anterior: campo de outra plataforma não pode
                  // seguir preenchido nem ser enviado por engano.
                  setDownload({
                    platform: event.target.value,
                    variant: "",
                    url: "",
                    name: "",
                    mediaType: "",
                    quality: ""
                  });
                  setFormError(null);
                }}
                className={inputClass}
              >
                {JOB_PLATFORMS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
            {platform?.variants && (
              <div>
                <span className={labelClass}>Tipo</span>
                <div
                  role="radiogroup"
                  aria-label="Tipo"
                  className="flex flex-wrap gap-1 rounded-xl border border-white/[0.07] bg-[#0c0c0e] p-1 sm:inline-flex"
                >
                  {platform.variants.map((variant) => {
                    const selected =
                      (download.variant || platform.variants?.[0]?.value) === variant.value;
                    return (
                      <button
                        key={variant.value}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        onClick={() => setDownload({ ...download, variant: variant.value, quality: "" })}
                        className={`h-10 flex-1 whitespace-nowrap rounded-lg px-4 text-sm font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-300/60 sm:flex-none ${
                          selected
                            ? "bg-violet-400/20 text-violet-100"
                            : "text-zinc-500 hover:text-violet-200"
                        }`}
                      >
                        {variant.label}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
            <div className="grid gap-3 sm:grid-cols-2">
              {platform && platform.input !== "name" && (
                <label className="block">
                  <span className={labelClass}>
                    {platform.input === "url-or-name" ? "Link da faixa" : "Link do conteúdo"}
                  </span>
                  <input
                    type="text"
                    value={download.url}
                    onChange={(event) => setDownload({ ...download, url: event.target.value })}
                    placeholder="https://..."
                    autoComplete="off"
                    spellCheck={false}
                    className={inputClass}
                  />
                </label>
              )}
              {platform && platform.input !== "url" && (
                <label className="block">
                  <span className={labelClass}>
                    {platform.input === "url-or-name"
                      ? "Ou pesquise pelo nome da música"
                      : "Nome para pesquisar"}
                  </span>
                  <input
                    type="text"
                    value={download.name}
                    onChange={(event) => setDownload({ ...download, name: event.target.value })}
                    placeholder="Shape of You"
                    autoComplete="off"
                    maxLength={500}
                    className={inputClass}
                  />
                </label>
              )}
              {(download.platform === "ytdl" || download.platform === "play_audio" || download.platform === "play_video") && (() => {
                const variant = download.variant || platform?.variants?.[0]?.value || download.platform;
                const audioVariant = variant.endsWith("_audio");
                return (
                  <label className="block">
                    <span className={labelClass}>{audioVariant ? "Qualidade do áudio" : "Qualidade do vídeo"}</span>
                    <select
                      value={download.quality}
                      onChange={(event) => setDownload({ ...download, quality: event.target.value })}
                      className={inputClass}
                    >
                      {audioVariant ? (
                        <>
                          <option value="">Automático (mais rápido)</option>
                          <option value="128">MP3 128 kbps</option>
                          <option value="192">MP3 192 kbps</option>
                          <option value="320">MP3 320 kbps</option>
                        </>
                      ) : (
                        <>
                          <option value="">Até 720p (padrão)</option>
                          <option value="360">Até 360p (mais leve)</option>
                          <option value="480">Até 480p</option>
                          <option value="720">Até 720p</option>
                          <option value="1080">Até 1080p (mais pesado)</option>
                        </>
                      )}
                    </select>
                  </label>
                );
              })()}
              {platform?.mediaTypes && (
                <label className="block">
                  <span className={labelClass}>Tipo de mídia</span>
                  <select
                    value={download.mediaType || platform.mediaTypeDefault || ""}
                    onChange={(event) =>
                      setDownload({ ...download, mediaType: event.target.value })
                    }
                    className={inputClass}
                  >
                    {platform.mediaTypes.map((mediaType) => (
                      <option key={mediaType} value={mediaType}>
                        {MEDIA_TYPE_LABELS[mediaType] ?? mediaType}
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </div>
          </>
        )}

        {formError && (
          <div role="alert" className="rounded-xl border border-red-400/20 bg-red-400/[0.06] px-4 py-3 text-xs leading-relaxed text-red-200">
            {formError}
          </div>
        )}

        <button type="submit" className={primaryButtonClass}>
          Criar trabalho
        </button>
      </form>

      {runner && (
        <div className="mt-4">
          <JobRunner
            key={runner.key}
            storeKey={runner.key}
            payload={runner.payload}
            jobId={runner.jobId}
            renderResult={renderResult}
            onCreated={(job) => { mergeJob(job); void loadJobs(true); }}
            onSettled={(job) => { mergeJob(job); void loadJobs(true); }}
          />
        </div>
      )}

      <div className="mt-7">
        <div className="flex items-center justify-between gap-3">
          <h3 className="text-sm font-semibold text-zinc-200">Seus trabalhos</h3>
          <button
            type="button"
            onClick={() => void loadJobs()}
            disabled={listLoading}
            className={secondaryButtonClass}
          >
            <Icon name="refresh" className="h-3.5 w-3.5" />
            {listLoading ? "Atualizando..." : "Atualizar"}
          </button>
        </div>

        {listError && (
          <div role="alert" className="mt-3 rounded-xl border border-red-400/20 bg-red-400/[0.06] px-4 py-3 text-xs leading-relaxed text-red-200">
            {listError}
          </div>
        )}

        {jobs === null && !listError ? (
          <p className="mt-3 text-xs text-zinc-500">Carregando seus trabalhos...</p>
        ) : jobs !== null && jobs.length === 0 ? (
          <div className="mt-3 rounded-xl border border-dashed border-white/[0.12] bg-white/[0.02] px-5 py-7 text-center text-xs text-zinc-600">
            Nenhum trabalho ainda. Crie um acima para acompanhar aqui.
          </div>
        ) : (
          <ul className="mt-3 divide-y divide-white/[0.06] overflow-hidden rounded-xl border border-white/[0.07]">
            {(jobs ?? []).map((listed) => {
              const active = !isTerminalJobStatus(listed.status);
              return (
                <li key={listed.id} className="flex flex-wrap items-center gap-3 bg-[#0c0c0e] px-4 py-3">
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium text-zinc-200">
                      {jobTypeLabel(listed.type)}
                      <span className="ml-2 text-xs font-normal text-zinc-500">
                        {formatJobTime(listed.queuedAt)}
                      </span>
                    </p>
                    {listed.status === "queued" && (
                      <p className="mt-0.5 text-xs text-zinc-500">
                        Posição {listed.queuePosition ?? "—"} na fila
                      </p>
                    )}
                    {listed.status === "failed" && listed.error?.message && (
                      <p className="mt-0.5 text-xs leading-relaxed text-red-300/80">
                        {listed.error.message}
                      </p>
                    )}
                  </div>
                  <span className={`rounded-full border px-2.5 py-1 text-[11px] font-medium ${statusChipClass(listed.status)}`}>
                    {jobStatusLabel(listed.status)}
                  </span>
                  <div className="flex gap-2">
                    <button type="button" onClick={() => attach(listed)} className={secondaryButtonClass}>
                      {active ? "Acompanhar" : listed.status === "succeeded" ? "Ver resultado" : "Ver"}
                    </button>
                    {active && (
                      <button
                        type="button"
                        onClick={() => void cancelFromList(listed)}
                        className={secondaryButtonClass}
                      >
                        Cancelar
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
        <p className="mt-2 text-[11px] leading-relaxed text-zinc-600">
          O resultado fica disponível por 30 minutos depois que o trabalho termina.
        </p>
      </div>
    </div>
  );
}
