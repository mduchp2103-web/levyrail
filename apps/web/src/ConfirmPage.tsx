import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ApiClient } from "./api.js";
import {
  createConfirmLinkApi,
  takeToken,
  type ConfirmationDone,
  type ConfirmationView,
  type ConfirmLinkApi,
  type LinkOutcome,
} from "./confirm-link.js";
import { Loading } from "./PageState.js";
import { Badge } from "./ui/Badge.js";
import { Button } from "./ui/Button.js";
import { Icon } from "./ui/Icon.js";
import { Skeleton } from "./ui/Skeleton.js";
import { absoluteUtc } from "./ui/Time.js";
import "./confirm-page.css";

/**
 * The client's link page (ADR-034 §3.2; visuals C12 #2203 §2; words C9, levyrail-ops #4 8048539806,
 * 8049388803, 8052043555; C12's delta, #2222 8058716360). DRAFT, held for January. One column, one primary. It shows the view's
 * allowlist only: no payload, cost, id, address or navigation. Opening it never confirms: the
 * view loads with the button, and only a press sends the confirm. The button and its line live in
 * one reserved slot, which the result replaces, so nothing below moves.
 */
const UNUSABLE =
  "This link has been used or is no longer valid. Your agency can show you the receipt, or send a new link.";
const CHECK_WORDS = { pass: "Passed", fail: "Failed", unknown: "Unknown" } as const;

function unreachableLine(retryAfterSeconds: number | null, now: number): string {
  const last =
    retryAfterSeconds === null
      ? "Try again in a moment."
      : `Try again after ${absoluteUtc(new Date(now + retryAfterSeconds * 1000).toISOString())}.`;
  return `Levyrail could not be reached. Your link may still work. ${last}`;
}

type Load =
  | { readonly kind: "loading" }
  | { readonly kind: "ready"; readonly view: ConfirmationView }
  | Exclude<LinkOutcome<never>, { kind: "ok" } | { kind: "unknown" }>;

type Act =
  | { readonly kind: "idle" }
  | { readonly kind: "asking" }
  | { readonly kind: "busy" }
  | { readonly kind: "done"; readonly done: ConfirmationDone }
  | Exclude<LinkOutcome<never>, { kind: "ok" }>;

/**
 * The frame every state shares: one landmark, one heading, the mark. Every state renders it at the
 * same place, so the heading stays mounted and can hold the focus while the page reads again.
 */
function Frame({
  children,
  heading,
}: {
  children: React.ReactNode;
  heading: React.RefObject<HTMLHeadingElement | null>;
}) {
  return (
    <main className="confirm-page">
      <img className="confirm-mark" src="/favicon.svg" alt="" width={32} height={32} />
      <h1 tabIndex={-1} ref={heading}>
        Confirm a receipt
      </h1>
      {children}
    </main>
  );
}

/**
 * A time as `absoluteUtc` draws it, its day and its time each kept whole, so at 320 the line
 * breaks only after the comma and "UTC" never stands alone (C12 on R10-F5).
 */
function CheckedAt({ at }: { at: string }) {
  const text = absoluteUtc(at);
  const cut = text.lastIndexOf(", ");
  return (
    <>
      <span className="confirm-nowrap">{text.slice(0, cut + 1)}</span>{" "}
      <span className="confirm-nowrap">{text.slice(cut + 2)}</span>
    </>
  );
}

/** The latest of the checks' times (R10-F5). The contract sends one check or more. */
function latestCheck(checks: readonly { checked_at: string }[]): string {
  return checks.reduce(
    (latest, c) => (Date.parse(c.checked_at) > Date.parse(latest) ? c.checked_at : latest),
    checks[0]?.checked_at ?? "",
  );
}

export function ConfirmPage({
  api,
  token,
  now = () => Date.now(),
}: {
  api: ConfirmLinkApi;
  /** From the fragment, already taken out of the address bar; null when there was none. */
  token: string | null;
  now?: () => number;
}) {
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [act, setAct] = useState<Act>({ kind: "idle" });
  const [attempt, setAttempt] = useState(0);
  const slot = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  /** The ask's safe choice, and its opener: the focus moves between them (C12, #2203 §2). */
  const inSlot = (part: "keep" | "opener") =>
    slot.current?.querySelector<HTMLButtonElement>(`[data-part="${part}"]`);
  const backToOpener = useRef(false);
  // False once the page has gone: a press's answer that lands later sets nothing.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const closeAsk = () => {
    // Never while the withdrawal is out (C7 S1, rule 5): closing would bring back the opener, and
    // with it a second POST while the first one's outcome is unknown.
    if (act.kind === "busy") return;
    backToOpener.current = true;
    setAct({ kind: "idle" });
  };
  /** Read the view again; the pressed button goes away, so the heading takes the focus (C7 nit). */
  const readAgain = () => {
    heading.current?.focus();
    setAct({ kind: "idle" });
    setAttempt((n) => n + 1);
  };

  useEffect(() => {
    let current = true;
    if (token === null) {
      setLoad({ kind: "unusable" });
      return;
    }
    setLoad({ kind: "loading" });
    void api.view(token).then((o) => {
      if (!current) return;
      // A read is never "unknown"; were it so, it is a read that did not answer.
      setLoad(
        o.kind === "ok"
          ? { kind: "ready", view: o.value }
          : o.kind === "unknown"
            ? { kind: "unreachable", retryAfterSeconds: null }
            : o,
      );
    });
    return () => {
      current = false;
    };
  }, [api, token, attempt]);

  const press = useCallback(() => {
    if (token === null || act.kind === "busy") return;
    setAct({ kind: "busy" });
    void api.confirm(token).then((o) => {
      // The page may have gone while the answer was on its way: then it sets nothing.
      if (!mounted.current) return;
      setAct(o.kind === "ok" ? { kind: "done", done: o.value } : o);
    });
  }, [api, token, act.kind]);

  // The result replaces the button: the focus goes to it (WCAG 2.4.3), in the same draw, so
  // nothing reads <body> between the result and its focus (C14, ops #4 8060822184).
  useLayoutEffect(() => {
    if (
      act.kind === "done" ||
      act.kind === "unusable" ||
      act.kind === "unreachable" ||
      act.kind === "unknown"
    )
      slot.current?.focus();
    // The ask opens on its safe choice; closed without an answer, the focus goes back to its opener.
    if (act.kind === "asking") inSlot("keep")?.focus();
    if (act.kind === "idle" && backToOpener.current) {
      backToOpener.current = false;
      inSlot("opener")?.focus();
    }
  }, [act.kind]);

  if (load.kind === "loading")
    return (
      <Frame heading={heading}>
        <div className="confirm-card" aria-busy="true">
          <Loading>Loading the receipt…</Loading>
          <Skeleton shape="title" width="3/4" />
          <Skeleton shape="badge" width="1/4" />
          <Skeleton shape="block" />
        </div>
        <div className="confirm-slot">
          <Skeleton shape="button" />
        </div>
      </Frame>
    );
  if (load.kind === "unusable")
    return (
      <Frame heading={heading}>
        <p role="alert" className="confirm-note">
          {UNUSABLE}
        </p>
      </Frame>
    );
  if (load.kind === "unreachable")
    return (
      <Frame heading={heading}>
        <p role="alert" className="confirm-note">
          {unreachableLine(load.retryAfterSeconds, now())}
        </p>
        <Button onClick={readAgain}>Try again</Button>
      </Frame>
    );

  const { view } = load;
  const confirmed = view.client_confirmed_version;
  return (
    <Frame heading={heading}>
      {/* Never "you": whoever opens the link may not be who confirmed (rule 10). The view has no
          current version, so the page never says whether the receipt changed. */}
      <p className="confirm-lead">
        {confirmed === null
          ? `${view.agency_display_name} asks you to confirm this receipt.`
          : `Version ${String(confirmed)} of this receipt was confirmed through a link sent to the address the agency registered for the client.`}
      </p>
      {confirmed !== null && (
        <p className="confirm-muted">
          To confirm a newer version, if there is one, withdraw this confirmation, then ask the
          agency for a new link.
        </p>
      )}
      <section className="confirm-card" aria-label="Receipt">
        <dl>
          <dt>Type</dt>
          <dd>
            <code>{view.type}</code>
          </dd>
          {/* R10-F5: which of the client's sites this is about. Text, never a link (ADR-034 §3.2). */}
          {view.target_host != null && (
            <>
              <dt>Site</dt>
              <dd className="confirm-host">{view.target_host}</dd>
            </>
          )}
          <dt>Result</dt>
          <dd>
            <Badge tone="success">Verified</Badge>
          </dd>
          {/* R10-F5: the one time that tells two receipts of one type apart at a glance, the
              latest signed check time (the view has at least one). The table keeps each. */}
          <dt>Checked</dt>
          <dd>
            <CheckedAt at={latestCheck(view.checks)} />
          </dd>
          <dt>Signature</dt>
          <dd>Signed by Levyrail</dd>
        </dl>
        <table tabIndex={0} aria-labelledby="confirm-checks" className="confirm-checks">
          <caption id="confirm-checks">Checks</caption>
          <thead>
            <tr>
              <th scope="col">Check</th>
              <th scope="col">Result</th>
              <th scope="col">Checked at</th>
            </tr>
          </thead>
          <tbody>
            {view.checks.map((c) => (
              <tr key={`${c.check}-${c.checked_at}`}>
                <td>
                  <code>{c.check}</code>
                </td>
                <td>{CHECK_WORDS[c.result]}</td>
                <td>{absoluteUtc(c.checked_at)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
      <div className="confirm-slot" tabIndex={-1} ref={slot}>
        {act.kind === "done" ? (
          <p role="status" className="confirm-done">
            {act.done.withdrawn
              ? "Withdrawn. The agency sees it on the receipt. You can close this page."
              : "Confirmed. The agency sees it on the receipt. You can close this page."}
          </p>
        ) : act.kind === "unusable" ? (
          <p role="alert" className="confirm-note">
            {UNUSABLE}
          </p>
        ) : act.kind === "unreachable" ? (
          <>
            <p role="alert" className="confirm-note">
              {unreachableLine(act.retryAfterSeconds, now())}
            </p>
            {/* Refused by the rate limit: nothing was recorded, the view is read again. */}
            <Button onClick={readAgain}>Try again</Button>
          </>
        ) : act.kind === "unknown" ? (
          <>
            {/* Never a second confirm whose outcome is unknown (rule 5), and no claim that the
                link still works: the click may have used it. Words: C9, ops #4 8053499519. */}
            <p role="alert" className="confirm-note">
              {confirmed === null
                ? "Levyrail could not tell whether your confirmation was recorded. Your agency can see it on the receipt, and can send you a new link if needed."
                : "Levyrail could not tell whether your withdrawal was recorded. Your agency can see it on the receipt, and can send you a new link if needed."}
            </p>
            <Button onClick={readAgain}>Check again</Button>
          </>
        ) : confirmed === null ? (
          <>
            <Button
              variant="primary"
              icon={<Icon name="user-check" />}
              loading={act.kind === "busy"}
              onClick={press}
            >
              Confirm as the client
            </Button>
            <p className="confirm-muted">
              Confirming records that you have seen this receipt. It is not your signature, and it
              checks nothing new.
            </p>
            <p role="status" className="confirm-status">
              {act.kind === "busy" ? "Confirming…" : ""}
            </p>
          </>
        ) : act.kind === "asking" || act.kind === "busy" ? (
          <div
            role="group"
            aria-label="Withdraw your confirmation?"
            className="confirm-ask"
            onKeyDown={(e) => {
              // Escape is "Keep it", while nothing has been sent yet.
              if (e.key === "Escape" && act.kind === "asking") closeAsk();
            }}
          >
            <p>Withdraw your confirmation? The agency will see it as withdrawn.</p>
            <Button icon={<Icon name="x" />} loading={act.kind === "busy"} onClick={press}>
              Withdraw
            </Button>{" "}
            <Button
              data-part="keep"
              variant="ghost"
              aria-disabled={act.kind === "busy" || undefined}
              onClick={closeAsk}
            >
              Keep it
            </Button>
          </div>
        ) : (
          <Button
            data-part="opener"
            icon={<Icon name="x" />}
            onClick={() => {
              setAct({ kind: "asking" });
            }}
          >
            Withdraw the confirmation
          </Button>
        )}
      </div>
    </Frame>
  );
}

/**
 * `/confirm` as Root mounts it: the token is taken from the fragment on the first render, and the
 * calls go through the anonymous client (no cookie). A second link opened in the same tab changes
 * only the fragment, so no new render comes by itself: on `hashchange` the new token is taken (and
 * the address cleaned) at once, and the page starts again from nothing for it (`key`), so the
 * first receipt, its button and any open ask go away (C10, levyrail-ops #5 8078293231).
 */
export function ConfirmRoute({ client }: { client: ApiClient }) {
  const [token, setToken] = useState(() => takeToken());
  const api = useMemo(() => createConfirmLinkApi(client), [client]);
  useEffect(() => {
    // A second link opened while the first confirm is in flight drops that answer, an unknown
    // outcome included: nothing is resent, and opening the first link again shows its state.
    const onHash = () => {
      if (window.location.hash.length > 1) setToken(takeToken());
    };
    window.addEventListener("hashchange", onHash);
    return () => {
      window.removeEventListener("hashchange", onHash);
    };
  }, []);
  return <ConfirmPage key={token ?? ""} api={api} token={token} />;
}
