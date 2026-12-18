"use client";

import Link from "next/link";
import { useState } from "react";
import { Icon } from "@components/dashboard/icons";
import { ApiError } from "@lib/auth/http";
import { useCurrentTimestamp } from "@lib/useCurrentTimestamp";

const CHANNEL_URL = process.env.NEXT_PUBLIC_WHATSAPP_CHANNEL_URL;
const planDateFormatter = new Intl.DateTimeFormat("pt-BR", {
  day: "2-digit",
  month: "2-digit",
  year: "numeric"
});

const ROLE_LABELS: Record<string, string> = {
  public: "Usuário",
  admin: "Administrador",
  owner: "Proprietário"
};

interface DashboardHomeProps {
  apiKey: string | null;
  keyLoading: boolean;
  keyError: boolean;
  revealed: boolean;
  onToggleReveal: () => void;
  onRotateApiKey: () => Promise<string>;
  plan: string | undefined;
  role: string | undefined;
  dailyRequests: number | undefined;
  dailyQuotaUsed: number | undefined;
  monthlyRequests: number | undefined;
  requestsUsed: number | undefined;
  limit: number | null | undefined;
  limitPeriod: "day" | "month" | undefined;
  planExpiresAt: string | null | undefined;
  requestCredits: number | undefined;
  creditExpiresAt: string | null | undefined;
  remainingRequests: number | null | undefined;
}

function planLabel(plan: string | undefined): string {
  if (!plan) return "Free";

  return plan.charAt(0).toUpperCase() + plan.slice(1);
}

function roleLabel(role: string | undefined): string {
  if (!role) return "Usuário";

  return ROLE_LABELS[role] ?? role.charAt(0).toUpperCase() + role.slice(1);
}

export default function DashboardHome({
  apiKey,
  keyLoading,
  keyError,
  revealed,
  onToggleReveal,
  onRotateApiKey,
  plan,
  role,
  dailyRequests,
  dailyQuotaUsed,
  monthlyRequests,
  requestsUsed: sessionRequestsUsed,
  limit,
  limitPeriod,
  planExpiresAt: sessionPlanExpiresAt,
  requestCredits,
  creditExpiresAt,
  remainingRequests: sessionRemainingRequests
}: DashboardHomeProps) {
  const currentTimestamp = useCurrentTimestamp();
  const currentPlan = plan;
  const currentRole = role;
  const planExpiresAt = sessionPlanExpiresAt;
  const usedRequests = sessionRequestsUsed ?? (
    currentPlan === "free" ? dailyRequests ?? 0 : monthlyRequests ?? 0
  );
  const requestLimit = limit ?? null;
  const credits = requestCredits ?? 0;
  // Restante real vindo do servidor: Basic é o saldo acumulativo
  // (pode passar de 1.500 na renovação); Free é a cota diária
  // restante mais o saldo pago; Gold é ilimitado.
  const remainingRequests =
    sessionRemainingRequests ??
    (requestLimit === null
      ? null
      : currentPlan === "basic"
        ? credits
        : Math.max(0, requestLimit - usedRequests) + credits);
  const label = planLabel(currentPlan);
  const requestsLabel =
    requestLimit === null
      ? "Ilimitado"
      : currentPlan === "basic"
        ? `${(remainingRequests ?? 0).toLocaleString("pt-BR")} restantes`
        : `${remainingRequests ?? 0}/${requestLimit + credits}`;
  const usagePercent =
    currentPlan === "basic"
      ? Math.min(100, Math.round(((remainingRequests ?? 0) / 1500) * 100))
      : requestLimit && requestLimit > 0
        ? Math.min(
            100,
            Math.round(
              ((dailyQuotaUsed ?? Math.min(usedRequests, requestLimit)) /
                (requestLimit + credits)) *
                100
            )
          )
        : 0;
  const canUseKey = Boolean(apiKey) && !keyError;
  const [copied, setCopied] = useState(false);
  const [confirmingRotation, setConfirmingRotation] = useState(false);
  const [rotating, setRotating] = useState(false);
  const [rotationError, setRotationError] = useState("");
  const [rotationDone, setRotationDone] = useState(false);

  function copyToken() {
    if (!canUseKey || !apiKey) return;

    navigator.clipboard
      .writeText(apiKey)
      .then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      })
      .catch(() => undefined);
  }

  async function rotateKey() {
    if (rotating) return;

    setRotating(true);
    setRotationError("");
    setRotationDone(false);
    try {
      await onRotateApiKey();
      setConfirmingRotation(false);
      setRotationDone(true);
      setCopied(false);
    } catch (rotateError) {
      setRotationError(
        rotateError instanceof ApiError
          ? rotateError.message
          : "Não foi possível rotacionar a chave. Tente novamente."
      );
    } finally {
      setRotating(false);
    }
  }

  return (
    <div className="grid gap-5 lg:grid-cols-[minmax(0,280px)_minmax(0,1fr)] lg:items-start">
      <section className="relative overflow-hidden rounded-2xl border border-white/[0.07] bg-[#151517] p-5 sm:p-6">
        <div
          aria-hidden="true"
          className="pointer-events-none absolute -right-16 -top-16 h-36 w-36 rounded-full bg-violet-500/10 blur-3xl"
        />
        <div className="relative">
          <div className="flex items-center gap-2 text-[13px] font-medium text-violet-300">
            <Icon name="sparkles" className="h-4 w-4" />
            Resumo da conta
          </div>

          <dl className="mt-5 space-y-4">
            <div className="flex items-center justify-between gap-3">
              <dt className="text-sm text-zinc-400">Plano</dt>
              <dd>
                <span className="rounded-full border border-violet-400/20 bg-violet-400/[0.08] px-2.5 py-1 text-xs font-semibold text-violet-200">
                  {label}
                </span>
              </dd>
            </div>

            {currentPlan !== "free" && planExpiresAt ? (
              <div className="flex items-center justify-between gap-3">
                <dt className="text-sm text-zinc-400">Validade</dt>
                <dd className="text-sm font-semibold tabular-nums text-white">
                  {planDateFormatter.format(new Date(planExpiresAt))}
                </dd>
              </div>
            ) : null}

            <div>
              <div className="flex items-center justify-between gap-3">
                <dt className="text-sm text-zinc-400">
                  {currentPlan === "basic"
                    ? "Saldo de requests"
                    : limitPeriod === "month"
                      ? "Restantes"
                      : "Restantes hoje"}
                </dt>
                <dd className="text-sm font-semibold text-white">{requestsLabel}</dd>
              </div>
              {requestLimit !== null && requestLimit > 0 ? (
                <div className="mt-2.5 h-1.5 overflow-hidden rounded-full bg-white/[0.06]">
                  <div
                    className="h-full rounded-full bg-gradient-to-r from-violet-500 to-violet-300 transition-[width] duration-500"
                    style={{ width: `${usagePercent}%` }}
                  />
                </div>
              ) : null}
              {currentPlan === "basic" ? (
                <p className="mt-2 text-xs leading-relaxed text-zinc-500">
                  O saldo acumula na renovação: o que sobra soma aos 1.500 do novo ciclo.
                  {creditExpiresAt
                    ? ` Válido até ${planDateFormatter.format(new Date(creditExpiresAt))}.`
                    : ""}
                </p>
              ) : (
                <p className="mt-2 text-xs leading-relaxed text-zinc-500">
                  {(dailyRequests ?? 0).toLocaleString("pt-BR")} usados hoje
                  {dailyQuotaUsed !== undefined
                    ? `; ${dailyQuotaUsed} consumiram a cota diária${
                        (dailyRequests ?? 0) > dailyQuotaUsed
                          ? " (repetição em cache não consome cota)"
                          : ""
                      }`
                    : ""}
                  {credits > 0
                    ? `. Inclui ${credits.toLocaleString("pt-BR")} de saldo pago preservado${
                        creditExpiresAt
                          ? `, válido até ${planDateFormatter.format(new Date(creditExpiresAt))}`
                          : ""
                      }`
                    : ""}
                  .
                </p>
              )}
            </div>

            <div className="flex items-center justify-between gap-3">
              <dt className="text-sm text-zinc-400">Cargo</dt>
              <dd className="flex items-center gap-1.5 text-sm font-medium text-zinc-200">
                <Icon name="user" className="h-4 w-4 text-zinc-500" />
                {roleLabel(currentRole)}
              </dd>
            </div>
          </dl>

          {currentPlan === "free" && planExpiresAt && currentTimestamp !== null && Date.parse(planExpiresAt) <= currentTimestamp ? (
            <div className="mt-5 rounded-xl border border-amber-300/15 bg-amber-300/[0.05] px-3 py-2.5 text-xs leading-relaxed text-amber-100/80">
              Seu plano pago venceu. A conta voltou ao Free.{" "}
              <Link href="/app/planos" className="font-semibold text-amber-100 hover:text-white">
                Renovar plano
              </Link>
            </div>
          ) : null}

          <Link
            href="/me"
            className="mt-6 flex h-10 w-full items-center justify-center gap-1.5 rounded-xl border border-white/[0.08] text-xs font-medium text-zinc-300 transition hover:border-violet-400/30 hover:bg-violet-400/[0.06] hover:text-violet-200"
          >
            Ver histórico completo
            <Icon name="chevron" className="h-3.5 w-3.5" />
          </Link>
        </div>
      </section>

      <div className="min-w-0 space-y-5">
        <section className="min-w-0 rounded-2xl border border-white/[0.07] bg-[#151517] p-5 sm:p-6">
          <h2 className="text-[17px] font-semibold text-white">API Key</h2>
          <p className="mt-3 text-[15px] leading-relaxed text-zinc-400">
            Sua API Key será confidencial, não compartilhe-a com ninguém!
          </p>

          <div className="mt-5 flex min-w-0 items-center gap-3">
            <button
              type="button"
              onClick={copyToken}
              disabled={!canUseKey}
              title="Copiar API Key"
              aria-label="Copiar API Key"
              className="flex h-12 min-w-0 flex-1 items-center gap-3 rounded-xl border border-white/[0.08] bg-[#0c0c0e] px-4 text-left transition hover:border-violet-400/30 hover:bg-[#111113] disabled:cursor-not-allowed disabled:opacity-60"
            >
              <span className="api-key-scroll min-w-0 flex-1 touch-pan-x overflow-x-auto whitespace-nowrap font-mono text-sm tracking-[0.18em] text-zinc-400">
                {keyLoading
                  ? "Carregando..."
                  : keyError
                    ? "Não foi possível carregar sua chave."
                    : revealed && apiKey
                      ? apiKey
                      : "•".repeat(22)}
              </span>
              <span
                aria-live="polite"
                className={`flex shrink-0 items-center gap-1.5 text-[10px] ${
                  copied ? "text-emerald-400" : "text-zinc-600"
                }`}
              >
                {copied ? "Copiado!" : <Icon name="copy" className="h-4 w-4" />}
              </span>
            </button>
            <button
              type="button"
              onClick={onToggleReveal}
              disabled={!canUseKey}
              aria-label={revealed ? "Ocultar API Key" : "Mostrar API Key"}
              className="flex h-12 w-11 shrink-0 items-center justify-center rounded-xl text-zinc-300 transition hover:bg-violet-400/10 hover:text-violet-200 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Icon name={revealed ? "eyeOff" : "eye"} className="h-5 w-5" />
            </button>
          </div>

          <div className="mt-4">
            {confirmingRotation ? (
              <div
                role="alertdialog"
                aria-label="Confirmar rotação da chave"
                className="rounded-xl border border-amber-300/20 bg-amber-300/[0.05] px-4 py-3.5"
              >
                <p className="text-sm leading-relaxed text-amber-100/90">
                  Rotacionar a chave? A chave atual para de funcionar{" "}
                  <strong className="font-semibold text-amber-50">imediatamente</strong> e
                  todas as integrações que usam a chave antiga precisarão ser atualizadas
                  com a nova. Use isto se a sua chave vazou ou foi compartilhada sem querer.
                </p>
                <div className="mt-3.5 flex flex-wrap gap-2.5">
                  <button
                    type="button"
                    onClick={rotateKey}
                    disabled={rotating}
                    className="flex h-10 items-center gap-1.5 rounded-xl border border-amber-300/30 bg-amber-300/[0.12] px-4 text-sm font-semibold text-amber-50 transition hover:bg-amber-300/[0.2] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-300 disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    <Icon name="refresh" className="h-4 w-4" />
                    {rotating ? "Rotacionando..." : "Sim, rotacionar agora"}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setConfirmingRotation(false);
                      setRotationError("");
                    }}
                    disabled={rotating}
                    className="flex h-10 items-center rounded-xl border border-white/[0.1] px-4 text-sm font-medium text-zinc-300 transition hover:bg-white/[0.05] hover:text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-violet-300 disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    Cancelar
                  </button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => {
                  setConfirmingRotation(true);
                  setRotationDone(false);
                  setRotationError("");
                }}
                disabled={!canUseKey || rotating}
                className="flex h-10 items-center gap-1.5 rounded-xl border border-white/[0.08] px-4 text-sm font-medium text-zinc-300 transition hover:border-amber-300/30 hover:bg-amber-300/[0.06] hover:text-amber-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-violet-300 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <Icon name="refresh" className="h-4 w-4" />
                Rotacionar chave
              </button>
            )}

            {rotationError ? (
              <p role="alert" className="mt-3 text-sm leading-relaxed text-red-300">
                {rotationError}
              </p>
            ) : null}
            {rotationDone ? (
              <p aria-live="polite" className="mt-3 text-sm leading-relaxed text-emerald-300">
                Chave rotacionada. A anterior foi revogada imediatamente; atualize suas
                integrações com a nova chave exibida acima.
              </p>
            ) : null}
          </div>

          <div className="mt-5">
            {label === "Free" ? (
              <Link
                href="/app/planos"
                className="flex h-12 w-full items-center justify-center rounded-xl border border-violet-400/20 bg-violet-400/[0.08] text-sm font-semibold text-violet-200 transition hover:border-violet-300/40 hover:bg-violet-400/15 hover:text-white"
              >
                Assine um plano para aumentar seus limites!
              </Link>
            ) : currentPlan === "basic" ? (
              <Link
                href="/app/planos"
                className="flex h-12 w-full items-center justify-center gap-2 rounded-xl border border-amber-300/20 bg-amber-300/[0.06] px-3 text-center text-sm font-semibold text-amber-100 transition hover:border-amber-200/35 hover:bg-amber-300/[0.12]"
              >
                <Icon name="sparkles" className="h-4 w-4 shrink-0" />
                Suba de nível com o plano Gold!
              </Link>
            ) : (
              <div className="flex h-12 w-full items-center justify-center gap-2 rounded-xl border border-violet-400/20 bg-violet-400/[0.06] text-sm font-medium text-violet-200">
                <Icon name="key" className="h-4 w-4" />
                Plano {label} ativo
              </div>
            )}
          </div>
        </section>

        <section className="rounded-2xl border border-white/[0.07] bg-[#151517] p-5 sm:p-6">
          <h2 className="flex items-center gap-2 text-[17px] font-semibold text-white">
            <Icon name="whatsapp" className="h-5 w-5 text-violet-300" />
            Canal de atualizações
          </h2>
          <p className="mt-3 text-[15px] leading-relaxed text-zinc-400">
            Acompanhe as novidades da Orbit API, incluindo novas funcionalidades, 
            melhorias, manutenções e possíveis instabilidades nos serviços
          </p>

          <a
            href={CHANNEL_URL ?? "#"}
            target={CHANNEL_URL ? "_blank" : undefined}
            rel={CHANNEL_URL ? "noreferrer" : undefined}
            onClick={(event) => {
              if (!CHANNEL_URL) event.preventDefault();
            }}
            className="mt-6 flex h-12 w-full items-center justify-center gap-2 rounded-xl border border-violet-400/20 bg-violet-400/[0.08] text-sm font-medium text-violet-200 transition hover:border-violet-300/40 hover:bg-violet-400/15 hover:text-white"
          >
            <Icon name="whatsapp" className="h-4 w-4" />
            Entrar no canal do WhatsApp
          </a>
        </section>
      </div>
    </div>
  );
}
