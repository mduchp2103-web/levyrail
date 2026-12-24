import { useEffect, useState } from "react";
import type { AccountApi, Usage } from "./planned-account.js";
import { StatCard } from "./ui/StatCard.js";
import { Time } from "./ui/Time.js";
import "./receipt-counter.css";

/**
 * The receipt counter (must-have 3, ADR-032 §3.8): today's actions against the plan's daily
 * quota and, once `GET /v1/usage` carries them, today's verifications on their own card. The
 * org is the session's (hard rule 2). A count is shown only as read; a read that fails shows
 * "—" with its reason, never 0.
 */

/** One daily count as `GET /v1/usage` gives it (spec §6.5; `verifications` per ADR-032 §3.8). */
export interface DailyCount {
  readonly used: number;
  readonly limit: number;
  readonly resets_at: string;
}

export type ReceiptCounterApi = Pick<AccountApi, "getUsage">;

const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const count = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;

/**
 * A daily count, or null when the value is absent or not one: the card is then not shown
 * (verifications before the route carries them) or shows the count as unreadable (actions).
 */
export function dailyCount(v: unknown): DailyCount | null {
  if (typeof v !== "object" || v === null) return null;
  const { used, limit, resets_at: at } = v as Record<string, unknown>;
  if (!count(used) || !count(limit) || typeof at !== "string" || !RFC3339.test(at)) return null;
  if (Number.isNaN(Date.parse(at))) return null;
  return { used, limit, resets_at: at };
}

const NOT_READ = "This count could not be read just now.";
/** The reason as visible text too: a title cannot be read by touch (C12 8018237785, option b). */
const WHY = ": could not be read just now";
const notRead = (
  <>
    <abbr title={NOT_READ}>Not available</abbr>
    {WHY}
  </>
);

function hint(c: DailyCount, now: number) {
  return c.used >= c.limit ? (
    <>
      Daily quota used; it resets <Time at={c.resets_at} now={now} />
    </>
  ) : (
    <>
      of {c.limit} a day; resets <Time at={c.resets_at} now={now} />
    </>
  );
}

type Read = { readonly kind: "loading" } | { readonly kind: "failed" } | Ready;
interface Ready {
  readonly kind: "ready";
  readonly actions: DailyCount | null;
  readonly verifications: DailyCount | null;
}

export function ReceiptCounter({
  api,
  now = () => new Date(),
}: {
  api: ReceiptCounterApi;
  now?: () => Date;
}) {
  const [read, setRead] = useState<Read>({ kind: "loading" });

  useEffect(() => {
    let live = true;
    api.getUsage().then(
      (u: Usage) => {
        if (!live) return;
        setRead({
          kind: "ready",
          actions: dailyCount(u.actions),
          verifications: dailyCount(
            (u as Usage & { readonly verifications?: unknown }).verifications,
          ),
        });
      },
      () => {
        if (live) setRead({ kind: "failed" });
      },
    );
    return () => {
      live = false;
    };
  }, [api]);

  const at = now().getTime();
  const actions = read.kind === "ready" ? read.actions : null;
  return (
    <section className="receipt-counter" aria-label="Receipts today">
      <StatCard
        label="Actions today"
        value={read.kind === "loading" ? undefined : actions === null ? "—" : String(actions.used)}
        hint={read.kind === "loading" ? undefined : actions === null ? notRead : hint(actions, at)}
      />
      {read.kind === "ready" && read.verifications !== null && (
        <StatCard
          label="Verifications today"
          value={String(read.verifications.used)}
          hint={hint(read.verifications, at)}
        />
      )}
    </section>
  );
}
