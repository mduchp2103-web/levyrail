import {
  type SyntheticEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useState,
} from "react";
import { LoadFailed, Loading } from "../PageState.js";
import { Button } from "../ui/Button.js";
import { StatCard } from "../ui/StatCard.js";
import { LineChart, VerdictBars, type VerdictKind } from "../v3/charts.js";
import {
  change,
  figures,
  type OwnerTotals,
  RANGES,
  type Range,
  readTotals,
  SHARE_BASE,
  shareOf,
  sourceWord,
  whole,
} from "./totals.js";
import "./owner.css";

/**
 * The owner's service totals (ops #5 8137919352, 8137951338; look: C12 8138145385; access: C2's
 * ADR-005 §18). A separate entry of the build (`owner.html`): nothing in the dashboard imports it,
 * so the bundle every customer downloads names neither this page nor its route. Without the
 * owner's step the API answers 404 and the page shows only the code field, the same to everyone.
 */

const TOTALS = "/v1/owner/totals";
const STEP_UP = "/v1/owner/step-up";
/** The owner's cookie lasts 10 minutes and is never renewed (C2 8138073313). */
const STEP_MS = 10 * 60 * 1000;

const CHECK_KINDS: readonly VerdictKind[] = [
  ["verified", "Verified", "success"],
  ["mismatch", "Mismatch", "danger"],
  ["other", "Not found or could not check", "neutral"],
];

function csrf(cookie: string): string | null {
  const m = /(?:^|;\s*)__Host-levyrail_csrf=([^;]+)/.exec(cookie);
  return m?.[1] ?? null;
}

const utcTime = (ms: number) =>
  new Date(ms).toLocaleTimeString("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "UTC",
  });

// Defaults made once, not on each render: a new function each time would change `read` and run
// its effect again, a read in a loop (C12 8138858970).
const browserFetch = (input: string, init?: RequestInit) => fetch(input, init);

/**
 * The step's answer other than 204, in words. Only the owner's own session reaches the count of
 * tries (429) or the read of the code (503); anyone else gets the same 404 (ADR-005 §18).
 */
function stepLine(r: Response): string {
  if (r.status === 429) {
    const after = Number(r.headers.get("Retry-After"));
    return Number.isSafeInteger(after) && after > 0
      ? `Too many tries. Try again in ${String(Math.ceil(after / 60))} min.`
      : "Too many tries. Try again later.";
  }
  if (r.status === 503) return "Could not check the code. Try again in a minute.";
  return "The code was not accepted.";
}

type State =
  | { kind: "reading" }
  | { kind: "code"; refused?: string }
  | { kind: "failed" }
  | { kind: "ready"; totals: OwnerTotals };

export function OwnerPage({
  fetcher = browserFetch,
  now = Date.now,
}: {
  fetcher?: (input: string, init?: RequestInit) => Promise<Response>;
  now?: () => number;
}) {
  const [state, setState] = useState<State>({ kind: "reading" });
  const [ends, setEnds] = useState<number | null>(null);

  const read = useCallback(async () => {
    // The page knows the step's end only when it sent the code. After a reload, or for a read that
    // answers after the end, the figures come with no end: then they end 10 minutes from this read's
    // start. That is never before the step's own end, and at most 10 minutes after it (C14 on part 2).
    const started = now();
    try {
      const r = await fetcher(TOTALS, { credentials: "same-origin", cache: "no-store" });
      if (r.status === 404) {
        setState({ kind: "code" });
        return;
      }
      const totals = r.ok ? readTotals(await r.json()) : null;
      if (totals !== null) setEnds((e) => e ?? started + STEP_MS);
      setState(totals === null ? { kind: "failed" } : { kind: "ready", totals });
    } catch {
      setState({ kind: "failed" });
    }
  }, [fetcher, now]);

  useEffect(() => {
    void read();
  }, [read]);

  // At the step's end the figures leave the screen; a new code brings them back.
  // A timer stands still while a laptop sleeps, so the clock is looked at again when the page comes
  // back into sight.
  useEffect(() => {
    if (ends === null) return;
    const end = () => {
      setEnds(null);
      setState({ kind: "code" });
    };
    const t = setTimeout(end, Math.max(0, ends - now()));
    const back = () => {
      if (now() >= ends) end();
    };
    document.addEventListener("visibilitychange", back);
    window.addEventListener("pageshow", back);
    return () => {
      clearTimeout(t);
      document.removeEventListener("visibilitychange", back);
      window.removeEventListener("pageshow", back);
    };
  }, [ends, now]);

  const send = async (code: string) => {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    const token = csrf(document.cookie);
    if (token !== null) headers["X-CSRF-Token"] = token;
    try {
      const started = now();
      const r = await fetcher(STEP_UP, {
        method: "POST",
        credentials: "same-origin",
        headers,
        body: JSON.stringify({ code }),
      });
      if (r.status !== 204) {
        setState({ kind: "code", refused: stepLine(r) });
        return;
      }
      setEnds(started + STEP_MS);
      setState({ kind: "reading" });
      await read();
    } catch {
      setState({ kind: "failed" });
    }
  };

  return (
    <div className="owner">
      <header className="owner-bar">
        <span className="owner-brand">
          Levyrail <span className="owner-brand-sub">· owner</span>
        </span>
        {state.kind === "ready" && (
          <span className="owner-ends">
            {ends === null ? "Code checked" : `Code checked · ends ${utcTime(ends)} UTC`}
          </span>
        )}
      </header>
      <main className="owner-main">
        {state.kind === "reading" && <Loading>Reading the totals…</Loading>}
        {state.kind === "code" && <CodeForm refused={state.refused} onSend={send} />}
        {state.kind === "failed" && (
          <LoadFailed
            onRetry={() => {
              setState({ kind: "reading" });
              void read();
            }}
          >
            Could not read the totals.
          </LoadFailed>
        )}
        {state.kind === "ready" && <Totals totals={state.totals} />}
      </main>
    </div>
  );
}

function CodeForm({
  refused,
  onSend,
}: {
  refused: string | undefined;
  onSend: (code: string) => Promise<void>;
}) {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = (e: SyntheticEvent) => {
    e.preventDefault();
    setBusy(true);
    void onSend(code.trim()).finally(() => {
      setBusy(false);
      setCode("");
    });
  };
  return (
    <form className="owner-code v3-card" onSubmit={submit}>
      {/* The same heading for everyone, so a screen reader lands on something (C12). */}
      <h1 className="lr-visually-hidden">Service totals</h1>
      <label htmlFor="owner-code">Code from your authenticator app</label>
      <input
        id="owner-code"
        inputMode="numeric"
        autoComplete="one-time-code"
        pattern="[0-9]{6}"
        maxLength={6}
        required
        value={code}
        onChange={(e) => {
          setCode(e.target.value);
        }}
      />
      {/* The dashboard's busy button (#2603): full colour, aria-busy, a second press does nothing. */}
      <Button type="submit" variant="primary" loading={busy}>
        Check
      </Button>
      {refused !== undefined && <p role="alert">{refused}</p>}
    </form>
  );
}

function Card({ title, link, children }: { title: string; link?: ReactNode; children: ReactNode }) {
  const id = useId();
  return (
    <section className="v3-card" aria-labelledby={id}>
      <div className="v3-card-head">
        <h2 id={id} className="v3-card-title">
          {title}
        </h2>
        {link}
      </div>
      <div className="v3-card-body owner-card-body">{children}</div>
    </section>
  );
}

/** A labelled meter row: the count, its share from a base of 20, the bar (aria-hidden). */
function Row({ label, n, base }: { label: string; n: number; base: number }) {
  const share = n === base ? null : shareOf(n, base);
  const width = base > 0 ? Math.min(100, Math.round((n * 100) / base)) : 0;
  return (
    <li className="owner-row">
      <span className="owner-row-label">{label}</span>
      <span className="owner-row-n">
        <strong>{whole(n)}</strong>
        {share !== null && <span className="owner-row-share"> {share}</span>}
      </span>
      <span className="v3-meter" aria-hidden="true">
        <span className="v3-meter-spent" style={{ width: `${String(width)}%` }} />
      </span>
    </li>
  );
}

function Totals({ totals }: { totals: OwnerTotals }) {
  const [range, setRange] = useState<Range>(30);
  const f = figures(totals, range);
  const { now, funnel, apart } = totals;
  const dayList = f.days.map((d) => d.day);
  const span = `in ${String(range)} days`;
  return (
    <>
      <div className="owner-head">
        <div>
          <h1>Service totals</h1>
          <p className="owner-lede">
            Totals only, no customer data · updated {utcTime(Date.parse(totals.generated_at))} UTC
          </p>
        </div>
        <div className="v3-filter" role="group" aria-label="Range">
          {RANGES.map((r) => (
            <button
              key={r}
              type="button"
              className="v3-chip"
              aria-pressed={r === range}
              onClick={() => {
                setRange(r);
              }}
            >
              {r} days
            </button>
          ))}
        </div>
      </div>

      <div className="owner-stats">
        <StatCard
          label="Accounts"
          value={whole(now.accounts)}
          hint={f.accountsWeek === null ? undefined : change(f.accountsWeek)}
        />
        <StatCard
          label="Active in 7 days"
          value={whole(now.active_7d)}
          hint={change(now.active_7d - now.active_prev_7d, "on the 7 before")}
        />
        <StatCard label="Checks" value={whole(f.checks)} hint={change(f.checksWeek)} />
        <StatCard label="Receipts signed" value={whole(f.signed)} hint={change(f.signedWeek)} />
        <StatCard label="Made public" value={whole(f.public)} hint={change(f.publicWeek)} />
        <StatCard
          label="Anchored"
          value={whole(f.anchored)}
          hint={`${whole(now.anchor_waiting)} wait for the next anchor`}
        />
      </div>

      <div className="owner-grid">
        <Card title="Checks a day">
          <VerdictBars
            title="VERIFIED, MISMATCH and the rest, per day"
            value={whole(f.checks)}
            sub={span}
            kinds={CHECK_KINDS}
            height={120}
            days={f.days.map((d) => ({
              day: d.day,
              counts: {
                verified: d.checks_verified,
                mismatch: d.checks_mismatch,
                other: d.checks_other,
              },
            }))}
          />
          {/* The chart's own legend gives words only; this one carries the totals (C12). */}
          <ul className="v3-legend owner-legend">
            {CHECK_KINDS.map(([k, word, tone]) => (
              <li key={k} data-tone={tone}>
                {word}{" "}
                <strong>
                  {whole(k === "verified" ? f.verified : k === "mismatch" ? f.mismatch : f.other)}
                </strong>
              </li>
            ))}
          </ul>
          {/* `owner_totals` leaves NOT_CHECKED out, so a run may be missing here (C14). */}
          <p className="owner-note">Actions without a check are not counted.</p>
        </Card>
        <Card title="Accounts">
          <LineChart
            title="All accounts, end of each day"
            value={whole(now.accounts)}
            sub={`${change(f.accountsRange, span)} · ${whole(now.new_today)} new today`}
            unit="accounts"
            fromFirst
            height={120}
            days={dayList}
            values={f.days.map((d) => d.accounts)}
          />
        </Card>
        <Card title="From account to public receipt">
          <p className="owner-note owner-since">Since the start</p>
          <ul className="owner-rows">
            <Row label="Accounts" n={funnel.accounts} base={funnel.accounts} />
            <Row label="Made a first check" n={funnel.first_check} base={funnel.accounts} />
            <Row
              label="Got a first signed receipt"
              n={funnel.first_signed_receipt}
              base={funnel.accounts}
            />
            <Row label="Made a receipt public" n={funnel.made_public} base={funnel.accounts} />
          </ul>
          {funnel.accounts < SHARE_BASE && (
            <p className="owner-note">Shares show from {SHARE_BASE} accounts.</p>
          )}
        </Card>
        <Card title="Checks by source">
          {f.sources.length === 0 ? (
            <p className="owner-note">No checks {span}.</p>
          ) : (
            <ul className="owner-rows">
              {f.sources.map((s) => (
                <Row
                  key={s.source}
                  label={sourceWord(s.source)}
                  n={s.checks}
                  base={f.sourcesTotal}
                />
              ))}
            </ul>
          )}
          {f.sources.length > 0 && f.sourcesTotal < SHARE_BASE && (
            <p className="owner-note">Shares show from {SHARE_BASE} checks.</p>
          )}
        </Card>
      </div>

      <Card
        title="Health"
        link={
          <a className="go" href="https://dash.cloudflare.com/" target="_blank" rel="noreferrer">
            Visits on Cloudflare ↗
          </a>
        }
      >
        <div className="owner-health">
          <LineChart
            title="Jobs waiting"
            value={whole(now.jobs_waiting)}
            sub={`${whole(now.jobs_stuck)} stuck`}
            unit="jobs"
            days={dayList}
            values={f.days.map((d) => d.jobs_waiting)}
          />
          {f.errors === 0 && now.errors_24h === 0 ? (
            <div className="owner-quiet">
              <p className="v3-chart-title">Errors</p>
              <p>No errors yet</p>
            </div>
          ) : (
            <LineChart
              title="Errors"
              value={whole(now.errors_24h)}
              sub="in 24 hours"
              unit="errors"
              days={dayList}
              values={f.days.map((d) => d.errors)}
            />
          )}
        </div>
      </Card>

      <p className="owner-apart">
        Counted apart, not in the figures above: <strong>{whole(apart.test_orgs)}</strong> test
        organisations and <strong>{whole(apart.sandbox_accounts)}</strong> sandbox accounts,{" "}
        <strong>{whole(apart.checks)}</strong> checks.
      </p>
    </>
  );
}
