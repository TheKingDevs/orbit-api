'use client';

import Link from 'next/link';
import { useState } from 'react';
import SessionGate from '@components/SessionGate';
import { Icon, type IconName } from '@components/dashboard/icons';
import { useAuth } from '@lib/auth/AuthProvider';
import {
  useUsageStats,
  type UsageDay,
  type UsageEndpoint,
  type UsageRequest,
  type UsagePagination
} from '@lib/auth/useUsage';

const PLAN_LABELS: Record<string, string> = {
  free: 'Free',
  basic: 'Basic',
  gold: 'Gold'
};

const ROLE_LABELS: Record<string, string> = {
  public: 'Usuário',
  admin: 'Administrador',
  owner: 'Proprietário'
};

const dayFormatter = new Intl.DateTimeFormat('pt-BR', { day: '2-digit' });
const shortDateFormatter = new Intl.DateTimeFormat('pt-BR', {
  day: '2-digit',
  month: 'short'
});
const timestampFormatter = new Intl.DateTimeFormat('pt-BR', {
  day: '2-digit',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit'
});

function planLabel(plan: string | undefined): string {
  if (!plan) return 'Free';

  return PLAN_LABELS[plan] ?? plan.charAt(0).toUpperCase() + plan.slice(1);
}

function roleLabel(role: string | undefined): string {
  if (!role) return 'Usuário';

  return ROLE_LABELS[role] ?? role.charAt(0).toUpperCase() + role.slice(1);
}

function dayNumber(date: string): string {
  return dayFormatter.format(new Date(`${date}T12:00:00`));
}

function shortDate(date: string): string {
  return shortDateFormatter.format(new Date(`${date}T12:00:00`)).replace('.', '');
}

function formatTimestamp(timestamp: number): string {
  return timestampFormatter.format(new Date(timestamp)).replace('.', '');
}

function formatDuration(durationMs: number): string {
  return durationMs >= 1000 ? `${(durationMs / 1000).toFixed(1)} s` : `${durationMs} ms`;
}

function statusTone(status: number): string {
  if (status >= 500) return 'border-red-400/20 bg-red-400/[0.08] text-red-300';
  if (status >= 400) return 'border-amber-400/20 bg-amber-400/[0.08] text-amber-300';

  return 'border-emerald-400/20 bg-emerald-400/[0.08] text-emerald-300';
}

function methodTone(method: string): string {
  return method === 'GET'
    ? 'border-violet-400/20 bg-violet-400/[0.08] text-violet-200'
    : 'border-sky-400/20 bg-sky-400/[0.08] text-sky-200';
}

interface SummaryCardProps {
  icon: IconName;
  label: string;
  value: string;
  detail?: string;
  progressPercent?: number;
}

function SummaryCard({ icon, label, value, detail, progressPercent }: SummaryCardProps) {
  if (progressPercent !== undefined) {
    return (
      <div className="rounded-2xl border border-white/[0.07] bg-[#151517] p-4">
        <div className="flex items-center justify-between gap-3">
          <span className="flex min-w-0 items-center gap-2 text-xs font-medium text-zinc-500">
            <Icon name={icon} className="h-4 w-4 shrink-0 text-violet-300" />
            <span className="truncate">{label}</span>
          </span>
          <span className="shrink-0 text-sm font-semibold tabular-nums text-white">{value}</span>
        </div>
        <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-white/[0.06]">
          <div
            className="h-full rounded-full bg-gradient-to-r from-violet-500 to-violet-300 transition-[width] duration-500"
            style={{ width: `${progressPercent}%` }}
          />
        </div>
      </div>
    );
  }
  return (
    <div className="rounded-2xl border border-white/[0.07] bg-[#151517] p-4">
      <div className="flex items-center gap-2 text-xs font-medium text-zinc-500">
        <Icon name={icon} className="h-4 w-4 text-violet-300" />
        {label}
      </div>
      <p className="mt-3 truncate text-xl font-semibold text-white">{value}</p>
      {detail ? <p className="mt-1 text-[11px] text-zinc-500">{detail}</p> : null}
    </div>
  );
}

function UsageChart({ daily, loading }: { daily: UsageDay[]; loading: boolean }) {
  const peak = daily.reduce((highest, day) => Math.max(highest, day.count), 0);
  const scale = Math.max(1, peak);
  const total = daily.reduce((sum, day) => sum + day.count, 0);
  const firstDay = daily[0]?.date;
  const lastDay = daily[daily.length - 1]?.date;

  return (
    <section className="rounded-2xl border border-white/[0.07] bg-[#151517] p-5 sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h2 className="flex items-center gap-2 text-[17px] font-semibold text-white">
            <Icon name="chart" className="h-5 w-5 text-violet-300" />
            Uso da API
          </h2>
          <p className="mt-2 text-sm text-zinc-400">
            Requisições processadas nos últimos {daily.length || 14} dias.
          </p>
        </div>
        <div className="text-right">
          <p className="text-2xl font-semibold tracking-tight text-white">{total}</p>
          <p className="text-xs text-zinc-500">no período</p>
        </div>
      </div>

      {loading ? (
        <div className="mt-8 h-48 animate-pulse rounded-xl bg-white/[0.03]" />
      ) : (
        <div className="mt-7 flex h-48 items-end gap-1.5 sm:gap-2">
          {daily.map((day) => {
            const height = day.count === 0 ? 3 : Math.max(8, Math.round((day.count / scale) * 100));

            return (
              <div
                key={day.date}
                className="group flex h-full min-w-0 flex-1 flex-col justify-end gap-2"
                title={`${day.count} ${day.count === 1 ? 'request' : 'requests'} em ${shortDate(day.date)}`}
              >
                <div className="relative flex w-full flex-1 items-end">
                  <div
                    className="w-full rounded-t-[4px] bg-gradient-to-t from-violet-500/50 to-violet-300/90 transition-all duration-300 group-hover:from-violet-400 group-hover:to-white"
                    style={{ height: `${height}%` }}
                  />
                </div>
                <span className="truncate text-center text-[10px] text-zinc-600">
                  {dayNumber(day.date)}
                </span>
              </div>
            );
          })}
        </div>
      )}

      <div className="mt-5 flex flex-wrap items-center justify-between gap-2 border-t border-white/[0.05] pt-4 text-xs text-zinc-500">
        <span>
          {firstDay && lastDay ? `${shortDate(firstDay)} — ${shortDate(lastDay)}` : 'Últimos 14 dias'}
        </span>
        <span>Pico de {peak} requests em um dia</span>
      </div>
    </section>
  );
}

function TopEndpoints({
  endpoints,
  loading
}: {
  endpoints: UsageEndpoint[];
  loading: boolean;
}) {
  const highest = endpoints.reduce((max, endpoint) => Math.max(max, endpoint.count), 0);
  const scale = Math.max(1, highest);

  return (
    <section className="rounded-2xl border border-white/[0.07] bg-[#151517] p-5 sm:p-6">
      <h2 className="flex items-center gap-2 text-[17px] font-semibold text-white">
        <Icon name="bot" className="h-5 w-5 text-violet-300" />
        Endpoints mais usados
      </h2>
      <p className="mt-2 text-sm text-zinc-400">Os recursos que mais movimentam sua conta.</p>

      {loading ? (
        <div className="mt-6 space-y-4">
          {Array.from({ length: 4 }).map((_, index) => (
            <div key={index} className="h-8 animate-pulse rounded-lg bg-white/[0.03]" />
          ))}
        </div>
      ) : endpoints.length > 0 ? (
        <ul className="mt-6 space-y-4">
          {endpoints.map((endpoint) => (
            <li key={endpoint.path}>
              <div className="flex items-center justify-between gap-3">
                <span
                  className="truncate font-mono text-xs text-zinc-300"
                  title={endpoint.path}
                >
                  {endpoint.path.replace(/^\/api\//, '')}
                </span>
                <span className="shrink-0 text-xs text-zinc-500">{endpoint.count}</span>
              </div>
              <div className="mt-2 h-1 overflow-hidden rounded-full bg-white/[0.05]">
                <div
                  className="h-full rounded-full bg-violet-400/60"
                  style={{ width: `${(endpoint.count / scale) * 100}%` }}
                />
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <div className="mt-6 rounded-xl border border-dashed border-white/[0.08] px-4 py-8 text-center">
          <p className="text-sm text-zinc-400">Nenhum endpoint usado ainda.</p>
          <p className="mt-1 text-xs text-zinc-600">Seu ranking aparecerá aqui.</p>
        </div>
      )}
    </section>
  );
}

function RequestHistory({
  requests,
  loading,
  refreshing,
  pagination,
  onPageChange,
  onLimitChange
}: {
  requests: UsageRequest[];
  loading: boolean;
  refreshing: boolean;
  pagination?: UsagePagination;
  onPageChange: (page: number) => void;
  onLimitChange: (limit: number) => void;
}) {
  return (
    <section className="rounded-2xl border border-white/[0.07] bg-[#151517] p-5 sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="flex items-center gap-2 text-[17px] font-semibold text-white">
            <Icon name="clock" className="h-5 w-5 text-violet-300" />
            Histórico de requisições
          </h2>
          <p className="mt-2 text-sm text-zinc-400">
            Acompanhe os últimos acessos feitos com sua conta.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-xl border border-white/[0.08] bg-[#101012] p-1" role="group" aria-label="Requisições por página">
            {[10, 50].map((limit) => (
              <button
                key={limit}
                type="button"
                onClick={() => onLimitChange(limit)}
                aria-pressed={(pagination?.limit ?? 10) === limit}
                className={`rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                  (pagination?.limit ?? 10) === limit
                    ? 'bg-violet-400/15 text-violet-200 shadow-sm ring-1 ring-violet-300/15'
                    : 'text-zinc-500 hover:text-zinc-200'
                }`}
              >
                {limit}
              </button>
            ))}
          </div>
          {pagination ? (
            <span className="rounded-full border border-white/[0.08] bg-white/[0.02] px-2.5 py-1 text-[11px] text-zinc-500">
              {pagination.total === 0
                ? '0 requisições'
                : `${(pagination.page - 1) * pagination.limit + 1}–${(pagination.page - 1) * pagination.limit + requests.length} de ${pagination.total}`}
            </span>
          ) : null}
        </div>
      </div>

      {loading ? (
        <div className="mt-6 space-y-2">
          {Array.from({ length: 5 }).map((_, index) => (
            <div key={index} className="h-14 animate-pulse rounded-xl bg-white/[0.03]" />
          ))}
        </div>
      ) : requests.length > 0 ? (
        <>
          <div className="mt-6 hidden grid-cols-[minmax(0,1fr)_72px_78px_120px] gap-3 border-b border-white/[0.06] pb-2 text-[10px] font-semibold uppercase tracking-[0.14em] text-zinc-600 sm:grid">
            <span>Endpoint</span>
            <span>Método</span>
            <span>Status</span>
            <span className="text-right">Quando</span>
          </div>

          <ul className="divide-y divide-white/[0.05]">
            {requests.map((request) => (
              <li
                key={request.id}
                className="flex flex-col gap-2 py-3.5 sm:grid sm:grid-cols-[minmax(0,1fr)_72px_78px_120px] sm:items-center sm:gap-3"
              >
                <div className="min-w-0">
                  <p
                    className="truncate font-mono text-xs text-zinc-200"
                    title={request.path}
                  >
                    {request.path}
                  </p>
                  <p className="mt-0.5 text-[10px] text-zinc-600">
                    {formatDuration(request.durationMs)}
                  </p>
                </div>

                <div className="flex items-center gap-2 sm:contents">
                  <span
                    className={`inline-flex w-fit items-center rounded-md border px-2 py-0.5 font-mono text-[10px] font-semibold ${methodTone(request.method)}`}
                  >
                    {request.method}
                  </span>
                  <span
                    className={`inline-flex w-fit items-center rounded-md border px-2 py-0.5 font-mono text-[10px] font-semibold ${statusTone(request.status)}`}
                  >
                    {request.status}
                  </span>
                  <span className="ml-auto text-[11px] text-zinc-500 sm:ml-0 sm:text-right">
                    {formatTimestamp(request.timestamp)}
                  </span>
                </div>
              </li>
            ))}
          </ul>
          {pagination && pagination.total > pagination.limit ? (
            <div className="mt-4 flex items-center justify-between border-t border-white/[0.06] pt-4">
              <button
                type="button"
                onClick={() => onPageChange(pagination.page - 1)}
                disabled={pagination.page <= 1 || refreshing}
                className="rounded-lg border border-white/[0.08] px-3 py-2 text-xs font-medium text-zinc-300 transition hover:bg-white/[0.04] disabled:cursor-not-allowed disabled:opacity-40"
              >
                Anterior
              </button>
              <span className="text-xs text-zinc-500">Página {pagination.page}</span>
              <button
                type="button"
                onClick={() => onPageChange(pagination.page + 1)}
                disabled={!pagination.hasMore || refreshing}
                className="rounded-lg border border-white/[0.08] px-3 py-2 text-xs font-medium text-zinc-300 transition hover:bg-white/[0.04] disabled:cursor-not-allowed disabled:opacity-40"
              >
                Próxima
              </button>
            </div>
          ) : null}
        </>
      ) : (
        <div className="mt-6 flex flex-col items-center justify-center rounded-xl border border-dashed border-white/[0.08] px-6 py-10 text-center">
          <Icon name="archive" className="h-9 w-9 text-zinc-600" />
          <p className="mt-3 text-sm font-medium text-zinc-300">
            Nenhuma requisição registrada
          </p>
          <p className="mt-1 max-w-sm text-xs leading-relaxed text-zinc-500">
            Use um endpoint da Orbit API para começar a acompanhar seu consumo por aqui.
          </p>
        </div>
      )}
    </section>
  );
}

function AccountContent() {
  const { user } = useAuth();
  const [historyPage, setHistoryPage] = useState(1);
  const [historyLimit, setHistoryLimit] = useState(10);
  const { data, loading, refreshing, error, reload } = useUsageStats(14, {
    page: historyPage,
    limit: historyLimit
  });
  const summary = data?.summary;
  const plan = summary?.plan ?? user?.plan;
  const role = summary?.role ?? user?.role;
  const used = summary?.requestsUsed ?? user?.requestsUsed ?? (
    plan === 'basic' ? user?.monthlyRequests ?? 0 : user?.dailyRequests ?? 0
  );
  const limit = summary?.limit ?? user?.limit ?? null;
  const credits = summary?.requestCredits ?? user?.requestCredits ?? 0;
  const remaining =
    summary?.remainingRequests ?? user?.remainingRequests ??
    (limit === null
      ? null
      : plan === 'basic'
        ? credits
        : Math.max(0, limit - used) + credits);
  const quotaTotal = limit === null ? null : limit + credits;
  const quotaUsed =
    quotaTotal === null
      ? 0
      : Math.min(quotaTotal, Math.max(0, quotaTotal - (remaining ?? quotaTotal)));
  const requestsLabel =
    limit === null
      ? 'Ilimitado'
      : plan === 'basic'
        ? `${(remaining ?? 0).toLocaleString('pt-BR')} restantes`
        : `${quotaUsed.toLocaleString('pt-BR')}/${quotaTotal?.toLocaleString('pt-BR')}`;
  const usagePercent =
    plan === 'basic'
      ? Math.min(100, Math.round(((remaining ?? 0) / 1500) * 100))
      : quotaTotal && quotaTotal > 0
        ? Math.min(100, Math.round((quotaUsed / quotaTotal) * 100))
        : 0;
  const displayName = user?.name?.trim() || user?.email?.split('@')[0] || 'Usuário';
  const initial = displayName.slice(0, 1).toUpperCase();
  const daily = data?.usage.daily ?? [];
  const endpoints = data?.usage.topEndpoints ?? [];
  const requests = data?.usage.recent ?? [];

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <Link
            href="/app"
            className="inline-flex items-center gap-1.5 text-xs font-medium text-zinc-400 transition hover:text-violet-200"
          >
            <Icon name="chevron" className="h-3.5 w-3.5 rotate-180" />
            Voltar ao dashboard
          </Link>
          <h1 className="mt-4 text-2xl font-semibold tracking-tight text-white sm:text-3xl">
            Minha conta
          </h1>
          <p className="mt-2 text-sm text-zinc-400">
            Acompanhe seu plano, consumo e histórico de requisições.
          </p>
        </div>

        <div className="flex min-w-0 items-center gap-3 rounded-2xl border border-white/[0.07] bg-[#151517] px-4 py-3">
          <span className="relative flex h-10 w-10 shrink-0 items-center justify-center overflow-hidden rounded-full border border-violet-400/20 bg-violet-400/15 text-sm font-semibold text-violet-200">
            {initial}
            {user?.picture ? (
              // The Google profile URL is user-specific and intentionally bypasses remote image optimization.
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={user.picture}
                alt=""
                aria-hidden="true"
                referrerPolicy="no-referrer"
                onError={(event) => { event.currentTarget.style.display = 'none'; }}
                className="absolute inset-0 h-full w-full object-cover"
              />
            ) : null}
          </span>
          <div className="min-w-0">
            <p className="truncate text-sm font-semibold text-white">{displayName}</p>
            <p className="truncate text-xs text-zinc-500">{user?.email}</p>
          </div>
        </div>
      </div>

      {error ? (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-400/20 bg-amber-400/[0.06] px-4 py-3 text-xs text-amber-200"
        >
          <span>
            Não foi possível carregar seu histórico agora. Os dados exibidos podem estar
            desatualizados.
          </span>
          <button
            type="button"
            onClick={reload}
            disabled={refreshing}
            className="rounded-lg border border-amber-300/30 px-3 py-1.5 font-medium text-amber-100 transition hover:bg-amber-300/10 disabled:cursor-wait disabled:opacity-60"
          >
            {refreshing ? "Tentando…" : "Tentar novamente"}
          </button>
        </div>
      ) : null}

      {summary?.isSuspended ? (
        <div className="rounded-xl border border-red-400/20 bg-red-400/[0.06] px-4 py-3 text-xs text-red-200">
          Sua conta está suspensa. Entre em contato com o suporte para mais informações.
        </div>
      ) : null}

      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <SummaryCard
          icon="sparkles"
          label="Plano"
          value={planLabel(plan)}
          detail="Plano atual da conta"
        />
        <SummaryCard
          icon="key"
          label={plan === 'basic' ? 'Saldo de requests' : 'Requests hoje'}
          value={requestsLabel}
          progressPercent={limit === null ? 0 : usagePercent}
        />
        <SummaryCard
          icon="user"
          label="Cargo"
          value={roleLabel(role)}
          detail="Permissões da conta"
        />
        <SummaryCard
          icon="chart"
          label="Total de requests"
          value={loading && !data ? '—' : String(data?.usage.totalRequests ?? 0)}
          detail="Registrados recentemente"
        />
      </div>

      <div className="grid gap-5 xl:grid-cols-[minmax(0,1.65fr)_minmax(0,1fr)]">
        <UsageChart daily={daily} loading={loading} />
        <TopEndpoints endpoints={endpoints} loading={loading} />
      </div>

      <RequestHistory
        requests={requests}
        loading={loading}
        refreshing={refreshing}
        pagination={data?.usage.pagination}
        onPageChange={setHistoryPage}
        onLimitChange={(limitValue) => {
          setHistoryLimit(limitValue);
          setHistoryPage(1);
        }}
      />
    </div>
  );
}

export default function Me() {
  return (
    <div className="min-h-screen bg-[#0b0b0d] text-white">
      <SessionGate>
        <AccountContent />
      </SessionGate>
    </div>
  );
}
