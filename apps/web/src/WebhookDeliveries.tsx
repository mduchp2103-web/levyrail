import { useEffect, useRef, useState } from "react";
import { isDefiniteRefusal } from "./api.js";
import { EmptyState } from "./EmptyState.js";
import { refocus } from "./focus.js";
import { Loading, LoadFailed } from "./PageState.js";
import { Badge, type Tone } from "./ui/Badge.js";
import { buttonClass } from "./ui/Button.js";
import { Card } from "./ui/Card.js";
import { type Column, Table } from "./ui/Table.js";
import {
  hostOf,
  WEBHOOK_EVENTS,
  type WebhookDeliveriesApi,
  type WebhookDelivery,
  type WebhookEndpoint,
} from "./webhooks.js";

/** Shown instead of "Send again" when the delivery's endpoint is off or no longer listed. */
export const OFF_WORDS =
  "Its endpoint is off or no longer listed, so a resend would not go out. Switch it on to send again.";

/**
 * The word "unknown" as ADR-028 AC-U4 explains it: the line under the "Unknown" pill, not the word
 * itself. A screen that shows it alone must show "Unknown" with it.
 */
export const UNKNOWN_WORDS =
  "We sent it and did not hear back; we will not send it again by ourselves";

/** The state as a short word, for its pill; what a word means stands on the line below. */
const STATE_WORDS: Readonly<Record<WebhookDelivery["state"], string>> = {
  pending: "Queued",
  claimed: "Sending",
  retry: "Will try again",
  delivered: "Delivered",
  failed: "Failed",
  unknown: "Unknown",
};
const STATE_NOTES: Readonly<Partial<Record<WebhookDelivery["state"], string>>> = {
  delivered: "The receiver answered with a success status",
  unknown: UNKNOWN_WORDS,
};

/**
 * The tone of a delivery's state. Delivered is info, not success: the receiver's 2xx is an answer,
 * not a check (hard rule 6). Unknown and the waits are warnings, failed is danger.
 */
const STATE_TONES: Readonly<Record<WebhookDelivery["state"], Tone>> = {
  pending: "warning",
  claimed: "info",
  retry: "warning",
  delivered: "info",
  failed: "danger",
  unknown: "warning",
};

/** The closed error codes (ADR-028 §2.6), in words. `other` has no text to show. */
export function errorWords(d: WebhookDelivery): string | null {
  switch (d.error) {
    case null:
      return null;
    case "destination_refused":
      return "The address was refused";
    case "connect":
      return "Could not connect";
    case "tls":
      return "The secure connection failed";
    case "timeout":
      return "No answer in time";
    case "too_large":
      return "The answer was too large";
    case "redirect":
      return "The receiver redirected (not followed)";
    case "http":
      return d.last_status === null
        ? "The receiver answered with an error"
        : `The receiver answered ${String(d.last_status)}`;
    case "lease_lost":
      return "The send was interrupted";
    case "endpoint_inactive":
      return "The endpoint was off";
    case "erased":
      return "The event was erased";
    case "other":
      return "Another error";
    default:
      // A code added after this page: shown as it is.
      return d.error;
  }
}

const TYPE_WORDS: Readonly<Record<string, string>> = {
  ...Object.fromEntries(WEBHOOK_EVENTS),
  "webhook.ping": "Test",
};

const keyOf = (d: WebhookDelivery) => `${d.event_id} ${d.endpoint_id}`;
/** "2026-12-17 08:30 UTC"; a time it cannot read says so, as ui/Time does, instead of throwing. */
const minute = (at: string) => {
  const t = new Date(at);
  if (Number.isNaN(t.getTime())) return "time unknown";
  return `${t.toISOString().slice(0, 16).replace("T", " ")} UTC`;
};

/** `test` and `resend` share 10 a minute per org (ADR-028 §2.6): the wait after a `429`. */
export const RATE_WINDOW_S = 60;
const UNCLEAR =
  "No clear answer arrived. Nothing is sent again by itself; the list was read again.";

type View = {
  readonly api: WebhookDeliveriesApi;
  readonly load: "loading" | "failed" | "ready";
  readonly rows: readonly WebhookDelivery[];
  readonly next: string | null;
  readonly more: "idle" | "loading" | "failed";
  /** The press in flight (a row key, or "test"): one at a time, never pressed twice. */
  readonly busy: string | null;
  readonly notes: Readonly<Record<string, string>>;
  /** Until when (ms) a `429` holds the sends back. */
  readonly waitUntil: number | null;
};
const fresh = (api: WebhookDeliveriesApi): View => ({
  api,
  load: "loading",
  rows: [],
  next: null,
  more: "idle",
  busy: null,
  notes: {},
  waitUntil: null,
});

/**
 * The deliveries of `/settings/webhooks` (ADR-028 AC-U4, AC-U5): the state and closed error of
 * each (event, endpoint) pair, "Send again" on `failed` and `unknown`, and "Send a test". Each
 * press is one request, never resent (hard rule 5); after it the list is read again. A `429`
 * shows the wait and holds both sends back until it is over.
 */
export function WebhookDeliveries({
  api,
  endpoints,
  now = Date.now,
}: {
  api: WebhookDeliveriesApi;
  endpoints: readonly WebhookEndpoint[];
  now?: () => number;
}) {
  const [view, setView] = useState<View>(() => fresh(api));
  const v = view.api === api ? view : fresh(api);
  if (view.api !== api) setView(v);
  const update = (f: (s: View) => View) => {
    setView((s) => (s.api === api ? f(s) : s));
  };
  const inFlight = useRef(false);
  // After a press the list is read again: a queued row loses its button, and the focus would drop
  // to <body> (WCAG 2.4.3). It goes to that row's note, which says what happened (C7 on ops #5).
  const noteEls = useRef(new Map<string, HTMLParagraphElement>());
  const settled = useRef<string | null>(null);
  useEffect(() => {
    if (v.busy !== null || settled.current === null) return;
    const key = settled.current;
    settled.current = null;
    refocus(noteEls.current.get(key));
  });
  const active = endpoints.filter((e) => e.active);
  const [chosen, setChosen] = useState<string>("");
  const target = active.find((e) => e.id === chosen) ?? active[0];
  const hosts = new Map(endpoints.map((e) => [e.id, hostOf(e.url)]));
  const hostFor = (id: string) => hosts.get(id) ?? "an endpoint no longer listed";
  // A resend to an endpoint that is off is closed by the server without a request, so it is not
  // offered: only an endpoint listed and on can take one.
  const isOn = (id: string) => active.some((e) => e.id === id);

  // While a 429 wait runs, tick once a second so the seconds left are shown.
  const [, tick] = useState(0);
  const left = v.waitUntil === null ? 0 : Math.ceil((v.waitUntil - now()) / 1000);
  useEffect(() => {
    if (v.waitUntil === null) return;
    const t = setInterval(() => {
      if (now() >= (v.waitUntil ?? 0)) update((s) => ({ ...s, waitUntil: null }));
      tick((n) => n + 1);
    }, 1000);
    return () => {
      clearInterval(t);
    };
  }, [v.waitUntil]);
  const waiting = left > 0;

  const reload = (initial: boolean) => {
    if (initial) update((s) => ({ ...s, load: "loading" }));
    return api.listWebhookDeliveries(null).then(
      (page) => {
        update((s) => ({ ...s, load: "ready", rows: page.data, next: page.next_cursor }));
      },
      () => {
        update((s) => ({ ...s, load: "failed" }));
      },
    );
  };
  useEffect(() => {
    void reload(true);
  }, [api]);

  function loadMore() {
    if (v.next === null || v.more === "loading") return;
    const cursor = v.next;
    update((s) => ({ ...s, more: "loading" }));
    api.listWebhookDeliveries(cursor).then(
      (page) => {
        update((s) => {
          const seen = new Set(s.rows.map(keyOf));
          const added = page.data.filter((d) => !seen.has(keyOf(d)));
          return { ...s, rows: [...s.rows, ...added], next: page.next_cursor, more: "idle" };
        });
      },
      () => {
        update((s) => ({ ...s, more: "failed" }));
      },
    );
  }

  /** One press: one request; the list is read again after any answer but a definite "no". */
  async function press(key: string, send: () => Promise<WebhookDelivery>, done: string) {
    // The wait is read at the press, not at the last render.
    if (inFlight.current || (v.waitUntil !== null && now() < v.waitUntil)) return;
    inFlight.current = true;
    update((s) => ({ ...s, busy: key, notes: { ...s.notes, [key]: "" } }));
    let note = done;
    let again = true;
    let waitUntil: number | null = null;
    try {
      await send();
    } catch (err) {
      if (isDefiniteRefusal(err)) {
        const { code, status } = err.problem;
        again =
          status === 404 || code === "delivery_not_resendable" || code === "endpoint_inactive";
        if (code === "rate_limited") {
          waitUntil = now() + RATE_WINDOW_S * 1000;
          note = `Too many sends in the last minute. Nothing was sent. Wait ${String(RATE_WINDOW_S)} seconds, then press again.`;
        } else if (code === "insufficient_role")
          note = "Only an admin or an owner can send. Nothing was sent.";
        else if (code === "delivery_not_resendable")
          note =
            "This delivery is no longer failed or unknown. Nothing was sent; the list was read again.";
        else if (code === "endpoint_inactive")
          note = "This endpoint is off. Nothing was sent; switch it on first.";
        else if (status === 404) note = "This is no longer there. The list was read again.";
        else note = `Not sent (${code}).`;
      } else note = UNCLEAR;
    }
    if (again) await reload(false);
    inFlight.current = false;
    settled.current = key;
    update((s) => ({ ...s, busy: null, waitUntil, notes: { ...s.notes, [key]: note } }));
  }

  const columns: readonly Column<WebhookDelivery>[] = [
    {
      key: "event",
      header: "Event",
      cell: (d) => (
        <>
          {TYPE_WORDS[d.type] ?? d.type}
          <br />
          <time dateTime={d.occurred_at}>{minute(d.occurred_at)}</time>
          <br />
          <code>{d.event_id}</code>
        </>
      ),
    },
    {
      key: "endpoint",
      header: "Endpoint",
      cell: (d) => <span className="webhook-host">{hostFor(d.endpoint_id)}</span>,
    },
    {
      key: "state",
      header: "State",
      cell: (d) => {
        const error = errorWords(d);
        return (
          <>
            <Badge tone={STATE_TONES[d.state]}>{STATE_WORDS[d.state]}</Badge>
            {STATE_NOTES[d.state] !== undefined && (
              <>
                <br />
                {STATE_NOTES[d.state]}
              </>
            )}
            {error !== null && (
              <>
                <br />
                {error}
              </>
            )}
            {d.next_attempt_at !== null && (
              <>
                <br />
                Next try <time dateTime={d.next_attempt_at}>{minute(d.next_attempt_at)}</time>
              </>
            )}
          </>
        );
      },
    },
    {
      key: "again",
      header: "Send again",
      cell: (d) => {
        const key = keyOf(d);
        const offered = d.state === "failed" || d.state === "unknown";
        return (
          <>
            {offered && !isOn(d.endpoint_id) && <p>{OFF_WORDS}</p>}
            {offered && isOn(d.endpoint_id) && (
              <button
                type="button"
                className={buttonClass("secondary", "sm")}
                aria-disabled={v.busy !== null || waiting}
                aria-label={`Send again ${d.event_id} to ${hostFor(d.endpoint_id)}`}
                onClick={() => {
                  void press(
                    key,
                    () => api.resendWebhookDelivery(d.event_id, d.endpoint_id),
                    "Queued again, with the same webhook-id. The list was read again.",
                  );
                }}
              >
                {v.busy === key ? "Sending…" : "Send again"}
              </button>
            )}
            <p
              role="status"
              className="webhook-again-note"
              tabIndex={-1}
              ref={(el) => {
                if (el === null) noteEls.current.delete(key);
                else noteEls.current.set(key, el);
              }}
            >
              {v.notes[key] ?? ""}
            </p>
          </>
        );
      },
    },
  ];

  const waitNote = waiting ? `Wait ${String(left)} seconds, then press again.` : "";

  return (
    <Card title="Deliveries">
      {target !== undefined ? (
        <div>
          {active.length > 1 && (
            <label>
              Endpoint to test{" "}
              <select
                value={target.id}
                onChange={(e) => {
                  setChosen(e.target.value);
                }}
              >
                {active.map((e) => (
                  <option key={e.id} value={e.id}>
                    {hostOf(e.url)}
                  </option>
                ))}
              </select>
            </label>
          )}
          <button
            type="button"
            className={buttonClass("secondary")}
            aria-disabled={v.busy !== null || waiting}
            aria-label={`Send a test to ${hostOf(target.url)}`}
            onClick={() => {
              const host = hostOf(target.url);
              void press(
                "test",
                () => api.sendWebhookTest(target.id),
                `Test queued for ${host}. This says it was queued, not that the receiver took it; its state is in the list below.`,
              );
            }}
          >
            {v.busy === "test" ? "Sending…" : "Send a test"}
          </button>
          <p role="status">{v.notes["test"] ?? ""}</p>
        </div>
      ) : (
        <p>Switch an endpoint on to send a test.</p>
      )}
      <p role="status">{waitNote}</p>
      {v.load === "loading" && <Loading />}
      {v.load === "failed" && (
        <LoadFailed onRetry={() => void reload(true)}>Could not load the deliveries.</LoadFailed>
      )}
      {v.load === "ready" && v.rows.length === 0 && (
        <EmptyState>
          <p>No delivery yet.</p>
        </EmptyState>
      )}
      {v.load === "ready" && v.rows.length > 0 && (
        <Table
          stack
          caption="Deliveries"
          captionHidden
          columns={columns}
          rows={v.rows}
          rowKey={keyOf}
        />
      )}
      {v.load === "ready" && v.next !== null && (
        <button
          type="button"
          className={buttonClass("secondary")}
          aria-disabled={v.more === "loading"}
          onClick={loadMore}
        >
          {v.more === "loading" ? "Loading…" : "Show more deliveries"}
        </button>
      )}
      {v.more === "failed" && <p role="status">Could not load more. Press again to try.</p>}
    </Card>
  );
}
