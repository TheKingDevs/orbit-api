import type { ReactNode } from "react";
import Link from "next/link";
import { NEWS } from "@lib/news";
import { APP_VERSION } from "@lib/appVersion";
import { Icon } from "@components/dashboard/icons";

/**
 * Item curto com destaque leve: **trecho** vira fonte um pouco mais
 * grossa, sem HTML cru. Usado para endpoint e nome do recurso.
 */
function renderItem(item: string): ReactNode[] {
  return item.split(/\*\*(.+?)\*\*/g).map((part, index) =>
    index % 2 === 1 ? (
      <strong
        key={index}
        className="font-medium text-zinc-100 [overflow-wrap:anywhere]"
      >
        {part}
      </strong>
    ) : (
      part
    )
  );
}

export default function NewsTimeline() {
  return (
    <div className="mx-auto w-full min-w-0">
      <header>
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-2 rounded-full border border-white/[0.07] bg-[#151517] px-3.5 py-1.5 text-[10px] font-semibold uppercase tracking-[0.16em] text-zinc-400">
            <Icon name="star" className="h-3.5 w-3.5 text-violet-300" />
            Acompanhe as novidades
          </span>
          <span className="inline-flex items-center gap-1.5 rounded-full border border-white/[0.07] bg-white/[0.03] px-2.5 py-1 text-[11px] font-medium text-zinc-500">
            Versão atual
            <span className="font-semibold text-zinc-300">{APP_VERSION}</span>
          </span>
        </div>
        <h1 className="mt-5 text-3xl font-semibold tracking-[-0.03em] text-white sm:text-4xl">
          Novidades
        </h1>
        <p className="mt-2 max-w-xl text-[15px] leading-relaxed text-zinc-400">
          O que mudou em cada versão da Orbit API, do mais recente ao
          lançamento.
        </p>
      </header>

      <ol
        aria-label="Linha do tempo de versões"
        className="relative mt-10 space-y-5"
      >
        <span
          aria-hidden="true"
          className="absolute bottom-6 left-[11px] top-6 w-px bg-[linear-gradient(to_bottom,rgba(167,139,250,0.55),rgba(255,255,255,0.08)_22%,rgba(255,255,255,0.08))]"
        />

        {NEWS.map((entry, index) => {
          const latest = index === 0;
          const headingId = `novidade-${entry.dateTime}-${entry.version.replaceAll(".", "-")}`;

          return (
            <li
              key={`${entry.dateTime}-${entry.version}-${entry.title}`}
              className="relative min-w-0 pl-9 sm:pl-14"
            >
              <span
                aria-hidden="true"
                className={`absolute left-0 top-5 flex h-6 w-6 items-center justify-center rounded-full border sm:top-6 sm:h-10 sm:w-10 ${
                  latest
                    ? "border-violet-300/40 bg-violet-400 text-[#171126] shadow-[0_0_0_5px_rgba(167,139,250,0.14)]"
                    : "border-white/[0.1] bg-[#101012]"
                }`}
              >
                {latest ? (
                  <Icon name="star" className="h-3.5 w-3.5 sm:h-4.5 sm:w-4.5" />
                ) : (
                  <span className="h-1.5 w-1.5 rounded-full bg-zinc-500 sm:h-2 sm:w-2" />
                )}
              </span>

              <article
                aria-labelledby={headingId}
                className={`min-w-0 rounded-2xl border p-5 motion-safe:transition-colors sm:p-6 ${
                  latest
                    ? "border-violet-400/25 bg-[linear-gradient(135deg,rgba(167,139,250,0.13),#151517_55%)] shadow-[0_18px_50px_-24px_rgba(167,139,250,0.5)]"
                    : "border-white/[0.07] bg-[#151517] hover:border-white/[0.12]"
                }`}
              >
                <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
                  <div className="min-w-0">
                    <h2
                      id={headingId}
                      className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5"
                    >
                      <span
                        className={`text-xl font-semibold tracking-[-0.02em] sm:text-2xl ${
                          latest ? "text-white" : "text-zinc-100"
                        }`}
                      >
                        v{entry.version}
                      </span>
                      {latest && (
                        <span className="rounded-full border border-violet-300/25 bg-violet-400/15 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-[0.12em] text-violet-200">
                          Mais recente
                        </span>
                      )}
                    </h2>
                    <p className="mt-1.5 text-[15px] font-medium leading-snug text-zinc-200">
                      {entry.title}
                    </p>
                  </div>
                  <time
                    dateTime={entry.dateTime}
                    className="shrink-0 rounded-full border border-white/[0.07] bg-white/[0.03] px-2.5 py-1 text-[11px] font-medium text-zinc-500"
                  >
                    {entry.date}
                  </time>
                </div>

                <p className="mt-3 max-w-2xl text-sm leading-relaxed text-zinc-400">
                  {entry.summary}
                </p>

                <ul className="mt-5 grid min-w-0 gap-x-8 gap-y-2.5 sm:grid-cols-2">
                  {entry.items.map((item) => (
                    <li
                      key={item}
                      className="flex min-w-0 gap-2.5 text-sm leading-relaxed text-zinc-400"
                    >
                      <Icon
                        name="check"
                        className={`mt-0.5 h-4 w-4 shrink-0 ${
                          latest ? "text-violet-300" : "text-violet-300/60"
                        }`}
                      />
                      <span className="min-w-0">
                        {renderItem(item)}
                      </span>
                    </li>
                  ))}
                </ul>

                {entry.link && (
                  <Link
                    href={entry.link.href}
                    className="group mt-5 inline-flex min-h-10 items-center gap-1.5 rounded-lg py-1 pr-1 text-sm font-medium text-violet-200 transition hover:text-violet-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-violet-300"
                  >
                    {entry.link.label}
                    <span
                      aria-hidden="true"
                      className="motion-safe:transition-transform motion-safe:group-hover:translate-x-0.5"
                    >
                      →
                    </span>
                  </Link>
                )}
              </article>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
