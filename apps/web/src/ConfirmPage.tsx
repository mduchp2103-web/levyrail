import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
 * 8049388803, 8052043555). DRAFT, held for January. One column, one primary. It shows the view's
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
  return `Levyrail could not be reached. Your link still works. ${last}`;
}

type Load =
  | { readonly kind: "loading" }
  | { readonly kind: "ready"; readonly view: ConfirmationView }
  | Exclude<LinkOutcome<never>, { kind: "ok" }>;

type Act =
  | { readonly kind: "idle" }
  | { readonly kind: "asking" }
  | { readonly kind: "busy" }
  | { readonly kind: "done"; readonly done: ConfirmationDone }
  | Exclude<LinkOutcome<never>, { kind: "ok" }>;

/** The frame every state shares: one landmark, one heading, the mark. */
function Frame({ children }: { children: React.ReactNode }) {
  return (
    <main className="confirm-page">
      <img className="confirm-mark" src="/favicon.svg" alt="" width={32} height={32} />
      <h1>Confirm a receipt</h1>
      {children}
    </main>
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

  useEffect(() => {
    let current = true;
    if (token === null) {
      setLoad({ kind: "unusable" });
      return;
    }
    setLoad({ kind: "loading" });
    void api.view(token).then((o) => {
      if (!current) return;
      setLoad(o.kind === "ok" ? { kind: "ready", view: o.value } : o);
    });
    return () => {
      current = false;
    };
  }, [api, token, attempt]);

  const press = useCallback(() => {
    if (token === null || act.kind === "busy") return;
    setAct({ kind: "busy" });
    void api.confirm(token).then((o) => {
      setAct(o.kind === "ok" ? { kind: "done", done: o.value } : o);
    });
  }, [api, token, act.kind]);

  // The result replaces the button: the focus goes to it (WCAG 2.4.3).
  useEffect(() => {
    if (act.kind === "done" || act.kind === "unusable" || act.kind === "unreachable")
      slot.current?.focus();
  }, [act.kind]);

  if (load.kind === "loading")
    return (
      <Frame>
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
      <Frame>
        <p role="alert" className="confirm-note">
          {UNUSABLE}
        </p>
      </Frame>
    );
  if (load.kind === "unreachable")
    return (
      <Frame>
        <p role="alert" className="confirm-note">
          {unreachableLine(load.retryAfterSeconds, now())}
        </p>
        <Button
          onClick={() => {
            setAttempt((n) => n + 1);
          }}
        >
          Try again
        </Button>
      </Frame>
    );

  const { view } = load;
  const confirmed = view.client_confirmed_version;
  return (
    <Frame>
      <p className="confirm-lead">
        {confirmed === null
          ? `${view.agency_display_name} asks you to confirm this receipt.`
          : `You confirmed version ${String(confirmed)} of this receipt.`}
      </p>
      <section className="confirm-card" aria-label="Receipt">
        <dl>
          <dt>Type</dt>
          <dd>
            <code>{view.type}</code>
          </dd>
          <dt>Result</dt>
          <dd>
            <Badge tone="success">Verified</Badge>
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
            {/* Never a second confirm whose first outcome is unknown (rule 5): read the view again,
                which shows whether the confirmation was recorded. */}
            <Button
              onClick={() => {
                setAct({ kind: "idle" });
                setAttempt((n) => n + 1);
              }}
            >
              Try again
            </Button>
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
          <div role="group" aria-label="Withdraw your confirmation?" className="confirm-ask">
            <p>Withdraw your confirmation? The agency will see it as withdrawn.</p>
            <Button loading={act.kind === "busy"} onClick={press}>
              Withdraw
            </Button>{" "}
            <Button
              variant="ghost"
              onClick={() => {
                setAct({ kind: "idle" });
              }}
            >
              Keep it
            </Button>
          </div>
        ) : (
          <Button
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
 * `/confirm` as Root mounts it: the token is taken from the fragment once, on the first render,
 * and the calls go through the anonymous client (no cookie).
 */
export function ConfirmRoute({ client }: { client: ApiClient }) {
  const [token] = useState(() => takeToken());
  const api = useMemo(() => createConfirmLinkApi(client), [client]);
  return <ConfirmPage api={api} token={token} />;
}
