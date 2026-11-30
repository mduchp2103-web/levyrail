import { useEffect, useMemo, useState } from "react";
import { ApiProblem } from "./api.js";
import type { AccountApi, CreatedApiKey } from "./planned-account.js";
import type { PlannedApi } from "./planned.js";
import { Link } from "./router.js";

type Api = Pick<AccountApi, "createApiKey"> & Pick<PlannedApi, "listActions">;
const GOAL_SECONDS = 600;

/** When this user first opened the page; only a time is stored, never a key or tenant data. */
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
 * First run (BETA_SCOPE §1.4, ADR-005 §2.2): sample workspace → agent key → first proposed
 * action, with a clock against the ten-minute goal. The page only watches for the first action;
 * the customer's own script proposes it (delegated mode: Levyrail makes no call for a customer).
 * The key is created once, shown once and kept in memory only; the script reads it from an
 * environment variable so it is not pasted into a file.
 */
export function Onboarding({
  api,
  userId,
  workspace,
  now = () => new Date(),
  pollMs = 3000,
}: {
  api: Api;
  userId: string;
  workspace: string;
  now?: () => Date;
  pollMs?: number;
}) {
  const [started] = useState(() => startedAt(userId, now()));
  const [seconds, setSeconds] = useState(0);
  const [firstAction, setFirstAction] = useState<string | null>(null);
  const [key, setKey] = useState<CreatedApiKey | null>(null);
  const [creating, setCreating] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const done = firstAction !== null;

  // The clock runs until the first action is seen and then stays at that moment.
  useEffect(() => {
    if (done) return;
    const elapsed = () => Math.max(0, Math.floor((now().getTime() - started.getTime()) / 1000));
    setSeconds(elapsed());
    const clockTimer = window.setInterval(() => {
      setSeconds(elapsed());
    }, 1000);
    let stopped = false;
    const look = () => {
      api.listActions({ limit: 1 }).then(
        (page) => {
          const first = page.data[0];
          if (stopped || first === undefined) return;
          setSeconds(elapsed());
          setFirstAction(first.action_id);
        },
        () => undefined, // keep watching: the next poll asks again
      );
    };
    look();
    const pollTimer = window.setInterval(look, pollMs);
    return () => {
      stopped = true;
      window.clearInterval(clockTimer);
      window.clearInterval(pollTimer);
    };
  }, [api, done, now, pollMs, started]);

  async function createKey() {
    setCreating(true);
    setMessage(null);
    try {
      setKey(await api.createApiKey({ kind: "agent", agent_name: "sample-agent" }));
    } catch (err) {
      setMessage(
        err instanceof ApiProblem
          ? err.problem.code === "key_limit_reached"
            ? "This workspace has the maximum number of live keys. Revoke one on the API keys page."
            : "The key was not created."
          : "No answer arrived, so a key may have been created. Check the API keys page and revoke any key you do not recognise.",
      );
    }
    setCreating(false);
  }

  const script = useMemo(() => {
    const expires = new Date(started.getTime() + 24 * 3600 * 1000).toISOString();
    const body = JSON.stringify({
      type: "custom.hello",
      payload: { message: "Hello from my agent" },
      estimate: { amount_micros: "0", currency: "USD" },
      expires_at: expires,
    });
    return [
      `curl -sS -X POST "${window.location.origin}/v1/actions" \\`,
      `  -H "Authorization: Bearer $LEVYRAIL_API_KEY" \\`,
      `  -H 'Idempotency-Key: "first-action-${userId}"' \\`,
      `  -H "Content-Type: application/json" \\`,
      `  -d '${body}'`,
    ].join("\n");
  }, [started, userId]);

  return (
    <section>
      <h1>Get started</h1>
      <p data-testid="clock">
        {done
          ? `First action proposed after ${clock(seconds)}${seconds <= GOAL_SECONDS ? ", within the ten-minute goal." : "."}`
          : `${clock(seconds)} since you started. Goal: a first proposed action within 10:00.`}
      </p>
      <ol>
        <li>
          <h2>Your workspace</h2>
          <p>
            {workspace} is ready, with a monthly budget counter, an approval policy (every action
            needs your approval) and an agent named sample-agent.
          </p>
        </li>
        <li>
          <h2>Create an agent key</h2>
          {key === null ? (
            <button type="button" disabled={creating} onClick={() => void createKey()}>
              Create the key for sample-agent
            </button>
          ) : (
            <>
              <p>
                Copy this key now: it is shown once. Put it in an environment variable, not in a
                file.
              </p>
              <pre data-testid="new-key">{`export LEVYRAIL_API_KEY='${key.key}'`}</pre>
            </>
          )}
          {message !== null && <p role="alert">{message}</p>}
        </li>
        <li>
          <h2>Propose your first action</h2>
          <p>
            Run this in the same terminal. Your agent proposes; nothing is executed until you
            approve it here.
          </p>
          <pre data-testid="script">{script}</pre>
        </li>
        <li>
          <h2>Approve it</h2>
          {done ? (
            <p>
              Your first action arrived.{" "}
              <Link to={`/actions/${encodeURIComponent(firstAction)}`}>Review and approve it</Link>
            </p>
          ) : (
            <p role="status">Waiting for your first action…</p>
          )}
        </li>
      </ol>
    </section>
  );
}
