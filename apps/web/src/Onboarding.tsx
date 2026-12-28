import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { isDefiniteRefusal } from "./api.js";
import { refocus } from "./focus.js";
import { type Copy, CopyCommand } from "./CopyCommand.js";
import { SecretKey } from "./SecretKey.js";
import type { AccountApi, CreatedApiKey } from "./planned-account.js";
import type { PlannedApi } from "./planned.js";
import { QuickstartTs } from "./QuickstartTs.js";
import { Link } from "./router.js";
import type { Check } from "./setup-fallback.js";
import { type SetupApi, SetupChecklist } from "./SetupChecklist.js";
import { CONNECTORS_PATH } from "./connectors.js";
import { APPROVALS_PATH } from "./routes.js";

type Api = Pick<AccountApi, "createApiKey"> & Pick<PlannedApi, "listActions">;
const GOAL_SECONDS = 600;

/** When this user first opened the page. Only that time is stored, under the user's id; never a key. */
function startedAt(userId: string, now: Date): Date {
  const name = `levyrail.onboarding.started.${userId}`;
  try {
    const stored = window.localStorage.getItem(name);
    if (stored !== null && !Number.isNaN(Date.parse(stored))) return new Date(stored);
    window.localStorage.setItem(name, now.toISOString());
  } catch {
    // Storage is unavailable: the clock runs from this visit.
  }
  return now;
}

const clock = (seconds: number) =>
  `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;

/**
 * The three calls of a delegated action (api-spec §4.1–§4.3) as the customer's own agent makes
 * them. `custom.hello` is always accepted and names no target, so the sample cannot touch
 * anything. The key and the token come from the environment, never from this page.
 */
function scripts(origin: string, expiresAt: string, run: string) {
  const auth = `  -H "Authorization: Bearer $LEVYRAIL_API_KEY" \\\n  -H "Content-Type: application/json" \\`;
  const propose = JSON.stringify({
    type: "custom.hello",
    payload: { message: "Hello from my agent" },
    estimate: { amount_micros: "0", currency: "USD" },
    expires_at: expiresAt,
  });
  return {
    propose: [
      `curl -sS -X POST "${origin}/v1/actions" \\`,
      auth,
      `  -H 'Idempotency-Key: "propose-${run}"' \\`,
      `  -d '${propose}'`,
    ].join("\n"),
    execute: [
      `ACTION_ID=<action_id from the answer above>`,
      `curl -sS -X POST "${origin}/v1/actions/$ACTION_ID/execution-token" \\`,
      auth,
      `  -H 'Idempotency-Key: "token-${run}"'`,
      `# Your agent now does its own work, then reports what happened:`,
      `EXECUTION_TOKEN=<execution_token from the answer above>`,
      `curl -sS -X POST "${origin}/v1/actions/$ACTION_ID/result" \\`,
      auth,
      `  -H 'Idempotency-Key: "result-${run}"' \\`,
      `  -d "{\\"execution_token\\":\\"$EXECUTION_TOKEN\\",\\"outcome\\":\\"succeeded\\",\\"cost\\":{\\"state\\":\\"unknown\\"}}"`,
    ].join("\n"),
  };
}

type Phase =
  | { readonly kind: "checking" | "waiting" }
  | { readonly kind: "had-actions" }
  | { readonly kind: "done"; readonly actionId: string; readonly seconds: number };

/**
 * First run (BETA_SCOPE §1.4, ADR-005 §2.2): sample workspace → agent key → first proposed
 * action, with a clock against the ten-minute goal. The page only watches for the first action;
 * the customer's own script proposes it (delegated mode: Levyrail makes no call for a customer).
 * Only an action that appears after the page found none counts: a workspace that already has
 * actions is told so and nothing is timed.
 */
export function Onboarding({
  api,
  userId,
  workspace,
  now = () => new Date(),
  pollMs = 3000,
  sdkPublished,
  setup,
  copy,
}: {
  api: Api;
  userId: string;
  workspace: string;
  now?: () => Date;
  pollMs?: number;
  sdkPublished?: boolean;
  /** Reads for the setup checklist; without them the page shows no checklist. */
  setup?: SetupApi;
  /** The clipboard for the Copy buttons; tests pass their own. */
  copy?: Copy;
}) {
  const clockNow = useRef(now);
  clockNow.current = now;
  const [started] = useState(() => startedAt(userId, now()));
  // Fixed for this visit, so pasting the script twice replays the same proposal (api-spec §1.6).
  const [visit] = useState(() => ({
    expiresAt: new Date(now().getTime() + 3600 * 1000).toISOString(),
    run: crypto.randomUUID(),
  }));
  const script = scripts(window.location.origin, visit.expiresAt, visit.run);
  const [seconds, setSeconds] = useState(0);
  const [phase, setPhase] = useState<Phase>({ kind: "checking" });
  // The first look failed and the watch is asking again: the checklist says it could not check.
  const [lookFailed, setLookFailed] = useState(false);
  const [key, setKey] = useState<CreatedApiKey | null>(null);
  const [keyState, setKeyState] = useState<"none" | "creating" | "shown" | "copied">("none");
  // What the checklist read for the key step: "done" when the workspace already has an agent key,
  // made on the API keys page or before a reload (walk 18).
  const [keyCheck, setKeyCheck] = useState<Check>("checking");
  const [message, setMessage] = useState<string | null>(null);
  const watching = phase.kind === "checking" || phase.kind === "waiting";

  useEffect(() => {
    if (!watching) return;
    const elapsed = () =>
      Math.max(0, Math.floor((clockNow.current().getTime() - started.getTime()) / 1000));
    setSeconds(elapsed());
    const clockTimer = window.setInterval(() => {
      setSeconds(elapsed());
    }, 1000);
    let stopped = false;
    let pollTimer = 0;
    let first = true;
    let wait = pollMs;
    const look = () => {
      // A tab that is not shown asks nothing: the cookie can become another user's meanwhile,
      // and nobody is looking at the clock. It looks again on its next turn after it is shown.
      if (document.visibilityState === "hidden") {
        pollTimer = window.setTimeout(look, pollMs);
        return;
      }
      api.listActions({ limit: 1 }).then(
        (page) => {
          if (stopped) return;
          setLookFailed(false);
          const action = page.data[0];
          if (action !== undefined)
            setPhase(
              first
                ? { kind: "had-actions" }
                : { kind: "done", actionId: action.action_id, seconds: elapsed() },
            );
          else {
            if (first) setPhase({ kind: "waiting" });
            first = false;
            wait = pollMs;
            pollTimer = window.setTimeout(look, wait);
          }
        },
        () => {
          // Refused or unreachable (a 429 too): ask again later, each time less often.
          if (stopped) return;
          setLookFailed(true);
          wait = Math.min(wait * 2, 60_000);
          pollTimer = window.setTimeout(look, wait);
        },
      );
    };
    look();
    return () => {
      stopped = true;
      window.clearInterval(clockTimer);
      window.clearTimeout(pollTimer);
    };
  }, [api, pollMs, started, watching]);

  // Keyboard focus (WCAG 2.4.3): the key's button is replaced by the key, then the key by a note,
  // so the step's heading takes the focus the pressed button had.
  const keyTitle = useRef<HTMLHeadingElement>(null);
  const keyBefore = useRef(keyState);
  useLayoutEffect(() => {
    const from = keyBefore.current;
    keyBefore.current = keyState;
    if (from !== keyState && from !== "none") refocus(keyTitle.current);
  }, [keyState]);

  async function createKey() {
    setKeyState("creating");
    setMessage(null);
    try {
      setKey(await api.createApiKey({ kind: "agent", agent_name: "sample-agent" }));
      setKeyState("shown");
    } catch (err) {
      setKeyState("none");
      setMessage(
        !isDefiniteRefusal(err)
          ? "No clear answer arrived, so a key may have been created. Check the API keys page and revoke any key you do not recognise."
          : err.problem.code === "key_limit_reached"
            ? "This workspace has the maximum number of live keys. A live key is one that is not revoked: revoke a key you no longer use on the API keys page, then create the new one."
            : `The key was not created (${err.problem.code}).`,
      );
    }
  }

  return (
    <section>
      <h1>Get started</h1>
      <p data-testid="clock">
        {phase.kind === "had-actions"
          ? "This workspace already has actions, so there is nothing to time."
          : phase.kind === "done"
            ? `First action proposed ${clock(phase.seconds)} after you first opened this page${phase.seconds <= GOAL_SECONDS ? ", within the ten-minute goal." : "."}`
            : `${clock(seconds)} since you first opened this page. Goal: a first proposed action within 10:00.`}
      </p>
      {/* The path that needs no plan comes first (maintainer 8135868321, C9 row 2): it is named
          here, and the timed steps below stay as they are. */}
      <p className="start-verify-first">
        Only want to check what your agent wrote? Connect a source on the{" "}
        <Link to={CONNECTORS_PATH}>Connections page</Link>; your agent then calls verify. The steps
        below hold an action until you approve it.
      </p>
      {setup !== undefined && (
        <SetupChecklist
          api={setup}
          actionSeen={
            phase.kind === "checking" ? (lookFailed ? "unknown" : null) : phase.kind !== "waiting"
          }
          keyMade={keyState === "shown" || keyState === "copied"}
          onKey={setKeyCheck}
        />
      )}
      <ol>
        <li>
          <h2>Your workspace</h2>
          <p>
            {workspace} starts with a monthly budget counter, an agent named sample-agent and a
            policy that asks for your approval. You can change the policy later.
          </p>
        </li>
        <li>
          <h2 ref={keyTitle} tabIndex={-1}>
            Create an agent key
          </h2>
          {keyState === "none" && keyCheck === "done" ? (
            <>
              <p>
                Your workspace already has an agent key. If it is not in this terminal yet, step 3
                shows how to put it there.
              </p>
              <button type="button" onClick={() => void createKey()}>
                Create another key
              </button>
            </>
          ) : keyState === "none" || keyState === "creating" ? (
            <button
              type="button"
              disabled={keyState === "creating"}
              onClick={() => void createKey()}
            >
              Create the key for sample-agent
            </button>
          ) : keyState === "shown" && key !== null ? (
            <>
              <p>
                In your terminal run the line below, paste the key at the empty prompt and press
                Enter. This keeps the key out of your shell history. The key is shown once.
              </p>
              <pre role="region" tabIndex={0} aria-label="Command that reads the key">
                read -rs LEVYRAIL_API_KEY &amp;&amp; export LEVYRAIL_API_KEY
              </pre>
              <SecretKey secret={key.key} />
              <button
                type="button"
                onClick={() => {
                  setKey(null);
                  setKeyState("copied");
                }}
              >
                I have copied it
              </button>
            </>
          ) : (
            <p>
              The key was shown once. If you lost it, revoke it on the API keys page and create
              another there.
            </p>
          )}
          {message !== null && <p role="alert">{message}</p>}
        </li>
        <li>
          <h2>Propose your first action</h2>
          <p>
            Run this in the same terminal. Your agent proposes; Levyrail decides by your policy.
          </p>
          {/* A key made on the API keys page, or before a reload, never showed the line above, so
          "the same terminal" had no key in it (walk 18). Not while that line is on screen. */}
          {keyState !== "shown" && (
            <>
              <p>
                If the key is not in this terminal yet, run this line first and paste the key you
                copied at the empty prompt:
              </p>
              <pre role="region" tabIndex={0} aria-label="Command that reads the key you copied">
                read -rs LEVYRAIL_API_KEY &amp;&amp; export LEVYRAIL_API_KEY
              </pre>
            </>
          )}
          <pre
            role="region"
            tabIndex={0}
            aria-label="Script that proposes an action"
            data-testid="script"
          >
            {script.propose}
          </pre>
          <CopyCommand text={script.propose} label="Copy the command that proposes" copy={copy} />
        </li>
        <li>
          <h2>Approve it</h2>
          {phase.kind === "done" ? (
            <p>
              Your first action arrived.{" "}
              <Link className="go" to={`/actions/${encodeURIComponent(phase.actionId)}`}>
                Review and approve it
              </Link>
            </p>
          ) : phase.kind === "had-actions" ? (
            <p>
              Your actions are on the <Link to={APPROVALS_PATH}>approvals page</Link>.
            </p>
          ) : phase.kind === "checking" && lookFailed ? (
            // Nothing is known yet: the first look failed. The watch looks again on its own.
            <p role="status">Could not check for actions yet. Looking again on its own…</p>
          ) : (
            <p role="status">Waiting for your first action…</p>
          )}
        </li>
        <li>
          <h2>Execute and report</h2>
          <p>
            After the approval your agent asks for an execution token, does its own work, and
            reports the result. Levyrail records what your agent reports as self-reported.
          </p>
          <pre
            role="region"
            tabIndex={0}
            aria-label="Script that executes and reports"
            data-testid="script-execute"
          >
            {script.execute}
          </pre>
          <CopyCommand
            text={script.execute}
            label="Copy the command that executes and reports"
            copy={copy}
          />
        </li>
      </ol>
      <QuickstartTs
        origin={window.location.origin}
        expiresAt={visit.expiresAt}
        {...(sdkPublished === undefined ? {} : { sdkPublished })}
      />
    </section>
  );
}
