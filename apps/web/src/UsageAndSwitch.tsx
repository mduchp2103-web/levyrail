import { type SyntheticEvent, useCallback, useEffect, useRef, useState } from "react";
import { isDefiniteRefusal } from "./api.js";
import type { AccountApi, KillSwitchStatus, Usage } from "./planned-account.js";

type Api = Pick<AccountApi, "getUsage" | "getKillSwitch" | "setKillSwitch">;
type Loaded<T> =
  { readonly kind: "loading" | "failed" } | { readonly kind: "ready"; readonly value: T };

/**
 * Usage of the day (ADR-005 §2.10: counts of actions, not money) and the org kill switch
 * (ADR-008 §2.5). The switch shown is always what the API last answered: after a change, also
 * one whose answer was lost, the state is read again and never assumed.
 */
export function UsageAndSwitch({ api }: { api: Api }) {
  const [usage, setUsage] = useState<Loaded<Usage>>({ kind: "loading" });
  const [status, setStatus] = useState<Loaded<KillSwitchStatus>>({ kind: "loading" });
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const latest = useRef(0);

  const readSwitch = useCallback(() => {
    const mine = ++latest.current;
    return api.getKillSwitch().then(
      (value) => {
        if (mine === latest.current) setStatus({ kind: "ready", value });
      },
      () => {
        if (mine === latest.current) setStatus({ kind: "failed" });
      },
    );
  }, [api]);
  useEffect(() => {
    api.getUsage().then(
      (value) => {
        setUsage({ kind: "ready", value });
      },
      () => {
        setUsage({ kind: "failed" });
      },
    );
    void readSwitch();
  }, [api, readSwitch]);

  async function change(e: SyntheticEvent, state: "on" | "off") {
    e.preventDefault();
    setBusy(true);
    setMessage(null);
    setStatus({ kind: "loading" }); // no stale state on the screen while the change is in flight
    try {
      await api.setKillSwitch({ scope: "org", state, reason: reason.trim() });
      setReason("");
    } catch (err) {
      setMessage(
        !isDefiniteRefusal(err)
          ? "No clear answer arrived, so the switch may or may not have changed. The state below is what the server has now."
          : err.problem.code === "validation_failed"
            ? "Give a reason a person can read (at most 500 characters)."
            : `The switch was not changed (${err.problem.code}).`,
      );
    }
    await readSwitch();
    setBusy(false);
  }

  const actions = usage.kind === "ready" ? usage.value.actions : null;
  const org = status.kind === "ready" ? status.value.org : null;
  const turnTo = org?.state === "on" ? "off" : "on";
  const othersOn =
    status.kind === "ready" &&
    (status.value.global.state === "on" || status.value.api_keys.some((k) => k.state === "on"));
  return (
    <section>
      <h1>Usage and kill switch</h1>
      <section aria-label="Usage">
        <h2>Actions today</h2>
        {usage.kind === "loading" && <p role="status">Loading…</p>}
        {usage.kind === "failed" && <p role="alert">Could not load the usage.</p>}
        {usage.kind === "ready" && actions !== null && (
          <>
            <p>
              {actions.used} of {actions.limit} actions used on {usage.value.day} (UTC), plan{" "}
              {usage.value.plan}. {actions.remaining} left; the count resets at {actions.resets_at}.
            </p>
            {actions.remaining <= 0 && (
              <p role="alert">
                The daily quota is used: new proposals are refused until {actions.resets_at}.
              </p>
            )}
          </>
        )}
      </section>
      <section aria-label="Kill switch">
        <h2>Kill switch</h2>
        {status.kind === "loading" && <p role="status">Reading the switch…</p>}
        {status.kind === "failed" && (
          <p role="alert">
            Could not read the switch, so its state is unknown.{" "}
            <button type="button" onClick={() => void readSwitch()}>
              Try again
            </button>
          </p>
        )}
        {message !== null && <p role="alert">{message}</p>}
        {status.kind === "ready" && org !== null && (
          <>
            {status.value.global.state === "on" && (
              <p role="alert">
                Levyrail's system-wide switch is ON: new proposals and execution tokens are refused
                for every workspace.
              </p>
            )}
            <p data-testid="org-switch">
              {org.state === "on"
                ? `Workspace switch ON since ${org.since ?? "an unknown time"}: Levyrail refuses new proposals and execution tokens for this workspace.`
                : othersOn
                  ? "Workspace switch OFF, but another switch above or below still applies."
                  : "Workspace switch OFF: proposals and execution tokens are accepted."}
            </p>
            <ul>
              {status.value.api_keys.map((k) => (
                <li key={k.api_key_id}>
                  Key {k.api_key_id}: switch {k.state} since {k.since}
                </li>
              ))}
            </ul>
            <p>
              {org.state === "on"
                ? "Switching off restores nothing by itself: revoked tokens stay revoked, and actions that became UNKNOWN stay UNKNOWN until someone settles them."
                : "Switching on makes Levyrail refuse every new proposal and execution token of this workspace, revoke the tokens already issued (their actions become UNKNOWN unless a result was reported) and stop its own dispatch. It cannot stop a call your agent has already started. Approvals, rejections, cancels, result reports and reads continue."}
            </p>
            <form onSubmit={(e) => void change(e, turnTo)}>
              <label>
                Reason (kept in the audit trail)
                <input
                  value={reason}
                  required
                  onChange={(e) => {
                    setReason(e.target.value);
                  }}
                />
              </label>
              <button type="submit" disabled={busy || reason.trim() === ""}>
                {turnTo === "on" ? "Switch on: refuse new proposals and tokens" : "Switch off"}
              </button>
            </form>
          </>
        )}
      </section>
    </section>
  );
}
