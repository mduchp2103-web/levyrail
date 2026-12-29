import {
  type ReactNode,
  type SyntheticEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { AnomalyAlerts, RULES } from "./AnomalyAlerts.js";
import type { AnomalyApi } from "./anomaly.js";
import { isDefiniteRefusal } from "./api.js";
import {
  type AccountApi,
  type ApiKey,
  type KillSwitchRequest,
  type KillSwitchStatus,
  listAllApiKeys,
  type SwitchState,
  type Usage,
} from "./planned-account.js";
import { refocus } from "./focus.js";
import { Loading, LoadFailed } from "./PageState.js";
import { EmptyState } from "./EmptyState.js";
import { KILL_SWITCH_CHANGED, killSwitchChanged } from "./PauseAll.js";
import { buttonClass } from "./ui/Button.js";
import { utcText } from "./ui/Time.js";

/** "free" reads as "Free plan": the API sends an open set of lower-case plan names. */
const planName = (plan: string): string => `${plan.charAt(0).toUpperCase()}${plan.slice(1)} plan`;

type Api = Pick<AccountApi, "getUsage" | "getKillSwitch" | "setKillSwitch" | "listApiKeys">;
export type Loaded<T> =
  { readonly kind: "loading" | "failed" } | { readonly kind: "ready"; readonly value: T };

/**
 * Usage of the day (ADR-005 §2.10: counts of actions, not money) and the kill switches of the
 * workspace and of each of its keys (ADR-008 §2.5, api-spec §4.6). The switch shown is always what the API last answered: after a change, also
 * one whose answer was lost, the state is read again and never assumed.
 */
export function UsageAndSwitch({
  api,
  alerts,
  settleMs = 3000,
  title = "Usage and kill switch",
  lead,
}: {
  api: Api;
  alerts?: AnomalyApi;
  /** The page's h1. Settings › General passes "General" (IA v2 Settings hub). */
  title?: string;
  /** Drawn first, under the h1, with this page's own usage read (one read, not two). */
  lead?: (usage: Loaded<Usage>) => ReactNode;
  /** How long the alerts wait for the first reads above before they are shown anyway. */
  settleMs?: number;
}) {
  const [usage, setUsage] = useState<Loaded<Usage>>({ kind: "loading" });
  const [status, setStatus] = useState<Loaded<KillSwitchStatus>>({ kind: "loading" });
  const [reason, setReason] = useState("");
  const [keys, setKeys] = useState<Loaded<readonly ApiKey[]>>({ kind: "loading" });
  const [keyId, setKeyId] = useState("");
  const [keyReason, setKeyReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  // Said in a status region once a change has been stored, so a screen reader hears it (W11-5).
  const [done, setDone] = useState("");
  // The alerts below are shown once the first reads above have an answer (or failed): what those
  // bring would push the alerts down (layout shift). They are mounted at once, so their own reads
  // run alongside; later reads keep the page as it is.
  const [settled, setSettled] = useState(false);
  if (!settled && usage.kind !== "loading" && status.kind !== "loading" && keys.kind !== "loading")
    setSettled(true);
  // A read above that never answers (no error, no timeout) must not hide the anomaly alerts for
  // good: after `settleMs` they are shown whatever is still loading.
  useEffect(() => {
    if (settled) return;
    const timer = window.setTimeout(() => {
      setSettled(true);
    }, settleMs);
    return () => {
      window.clearTimeout(timer);
    };
  }, [settled, settleMs]);
  const latest = useRef(0);
  const latestUsage = useRef(0);
  const latestKeys = useRef(0);
  // Keyboard focus (WCAG 2.4.3): the forms are hidden while a change is in flight, so the button
  // that was pressed is gone. Once the state is read again, the line it changed takes the focus.
  const switchSection = useRef<HTMLElement>(null);
  const reasonField = useRef<HTMLInputElement>(null);
  const keyReasonField = useRef<HTMLInputElement>(null);
  // Which reason a press found empty: the field says why and takes the focus (review S2).
  const [needReason, setNeedReason] = useState<"org" | "key" | null>(null);
  // Counts the presses that found a reason empty: the focus moves in an effect, after the hint is
  // in the page, so a screen reader hears the field together with its reason (review S1 of C7).
  const [nudge, setNudge] = useState(0);
  useEffect(() => {
    if (nudge === 0 || needReason === null) return;
    (needReason === "org" ? reasonField : keyReasonField).current?.focus();
  }, [nudge, needReason]);
  const changed = useRef<KillSwitchRequest | null>(null);
  const notice = useRef<HTMLParagraphElement>(null);
  useLayoutEffect(() => {
    const request = changed.current;
    if (request === null || status.kind === "loading") return;
    changed.current = null;
    const root = switchSection.current;
    const line =
      request.scope === "org"
        ? root?.querySelector<HTMLElement>('[data-testid="org-switch"]')
        : [...(root?.querySelectorAll<HTMLElement>("[data-key-switch]") ?? [])].find(
            (li) => li.dataset.keySwitch === request.api_key_id,
          );
    refocus(notice.current ?? line ?? root?.querySelector("h2"));
  }, [status]);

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
  // Each read keeps the number of its latest call: an answer that is not the latest, or that lands
  // after the page is gone, is dropped (setting state then made React read `window.event` once jsdom
  // was torn down and failed an unrelated CI run).
  const readUsage = useCallback(() => {
    const mine = ++latestUsage.current;
    setUsage({ kind: "loading" });
    api.getUsage().then(
      (value) => {
        if (mine === latestUsage.current) setUsage({ kind: "ready", value });
      },
      () => {
        if (mine === latestUsage.current) setUsage({ kind: "failed" });
      },
    );
  }, [api]);
  const readKeys = useCallback(() => {
    const mine = ++latestKeys.current;
    setKeys({ kind: "loading" });
    listAllApiKeys(api).then(
      (value) => {
        if (mine === latestKeys.current) setKeys({ kind: "ready", value });
      },
      () => {
        if (mine === latestKeys.current) setKeys({ kind: "failed" });
      },
    );
  }, [api]);
  useEffect(() => {
    readUsage();
    readKeys();
    void readSwitch();
    return () => {
      // The page is gone: every read still in the air is now out of date.
      latestUsage.current += 1;
      latestKeys.current += 1;
      latest.current += 1;
    };
  }, [readUsage, readKeys, readSwitch]);
  // A change from the top bar or the paused banner: this page shows the new state too.
  useEffect(() => {
    const again = () => void readSwitch();
    window.addEventListener(KILL_SWITCH_CHANGED, again);
    return () => {
      window.removeEventListener(KILL_SWITCH_CHANGED, again);
    };
  }, [readSwitch]);

  // The key's name where it has one (an agent key), else its prefix, else its id.
  const keyName = (id: string) => {
    const k = keys.kind === "ready" ? keys.value.find((x) => x.id === id) : undefined;
    return k === undefined ? id : k.kind === "agent" ? (k.agent_name ?? k.prefix) : k.prefix;
  };

  async function change(e: SyntheticEvent, request: KillSwitchRequest) {
    e.preventDefault();
    // The button stays in the Tab order while the reason is empty (aria-disabled), so it must not act.
    if (request.reason === "") {
      setNeedReason(request.scope === "org" ? "org" : "key");
      setNudge((n) => n + 1);
      return;
    }
    setNeedReason(null);
    changed.current = request;
    setBusy(true);
    setMessage(null);
    setDone("");
    setStatus({ kind: "loading" }); // no stale state on the screen while the change is in flight
    try {
      await api.setKillSwitch(request);
      setDone(
        request.scope === "org"
          ? request.state === "on"
            ? "All agents are now paused."
            : "Agents are no longer paused."
          : `${keyName(request.api_key_id)} is ${request.state === "on" ? "now paused" : "no longer paused"}.`,
      );
      if (request.scope === "org") setReason("");
      else setKeyReason("");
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
    killSwitchChanged(); // the top bar and the paused banner read it again
    setBusy(false);
  }

  const actions = usage.kind === "ready" ? usage.value.actions : null;
  const org = status.kind === "ready" ? status.value.org : null;
  const turnTo = org?.state === "on" ? "off" : "on";
  const keyStates = new Map(
    status.kind === "ready" ? status.value.api_keys.map((k) => [k.api_key_id, k.state]) : [],
  );
  // A revoked key is not offered, unless its switch is still on: that one can be turned off.
  const offered = (keys.kind === "ready" ? keys.value : []).filter(
    (k) => k.revoked_at === null || keyStates.get(k.id) === "on",
  );
  const chosen = offered.find((k) => k.id === keyId) ?? offered[0];
  const keyTurnTo: SwitchState =
    chosen !== undefined && keyStates.get(chosen.id) === "on" ? "off" : "on";
  const othersOn =
    status.kind === "ready" &&
    (status.value.global.state === "on" || status.value.api_keys.some((k) => k.state === "on"));
  return (
    <section>
      <h1>{title}</h1>
      {lead?.(usage)}
      <section aria-label="Usage" id="usage" className="lr-card section-card">
        <h2>Actions today</h2>
        {usage.kind === "loading" && <Loading />}
        {usage.kind === "failed" && (
          <LoadFailed onRetry={readUsage}>Could not load the usage.</LoadFailed>
        )}
        {usage.kind === "ready" && actions !== null && (
          <>
            <p>
              {actions.used} of {actions.limit} actions used on {usage.value.day} (UTC),{" "}
              {planName(usage.value.plan)}. {actions.remaining} left; the count resets at{" "}
              {utcText(actions.resets_at)}.
            </p>
            {actions.remaining <= 0 && (
              <p role="alert">
                The daily quota is used: new proposals are refused until{" "}
                {utcText(actions.resets_at)}.
              </p>
            )}
          </>
        )}
      </section>
      <section aria-label="Kill switch" ref={switchSection} className="lr-card section-card">
        <h2 tabIndex={-1}>Kill switch</h2>
        {status.kind === "loading" && <Loading>Reading the switch…</Loading>}
        {status.kind === "failed" && (
          <LoadFailed onRetry={() => void readSwitch()}>
            Could not read the switch, so its state is unknown.
          </LoadFailed>
        )}
        {/* Said, not drawn: the card's own line below already shows the new state, so the two
            stood one above the other just after a change (C12's nit on #2794). */}
        <p role="status" className="lr-visually-hidden">
          {done}
        </p>
        {message !== null && (
          <p role="alert" tabIndex={-1} ref={notice}>
            {message}
          </p>
        )}
        {status.kind === "ready" && org !== null && (
          <>
            {status.value.global.state === "on" && (
              <p role="alert">
                Levyrail's system-wide switch is ON: new proposals and execution tokens are refused
                for every workspace.
              </p>
            )}
            <p data-testid="org-switch" tabIndex={-1}>
              {org.state === "on"
                ? `Agents paused since ${org.since === null ? "an unknown time" : utcText(org.since)}: Levyrail refuses new proposals and execution tokens for this workspace.`
                : othersOn
                  ? "Agents not paused here, but another pause above or below still applies."
                  : "Agents not paused."}
            </p>
            {org.state === "on" && setBy(org) !== "" && <p>{setBy(org).trim()}</p>}
            {status.value.api_keys.length > 0 && (
              <ul>
                {status.value.api_keys.map((k) => (
                  <li key={k.api_key_id} data-key-switch={k.api_key_id} tabIndex={-1}>
                    Key {k.api_key_id}: {k.state === "on" ? "paused" : "not paused"} since {k.since}
                    {k.state === "on" && setBy(k) !== "" && `.${setBy(k)}`}
                  </li>
                ))}
              </ul>
            )}
            <p>
              {org.state === "on"
                ? "Resuming restores nothing by itself: revoked tokens stay revoked, and actions that became UNKNOWN stay UNKNOWN until someone settles them."
                : "Pausing makes Levyrail refuse every new proposal and execution token of this workspace, revoke the tokens already issued (their actions become UNKNOWN unless a result was reported) and stop its own dispatch. It cannot stop a call your agent has already started. Approvals, rejections, cancels, result reports and reads continue."}
            </p>
            <form
              className="lr-switch-form"
              noValidate
              onSubmit={(e) =>
                void change(e, { scope: "org", state: turnTo, reason: reason.trim() })
              }
            >
              <label>
                Reason (required, kept in the audit trail)
                <input
                  ref={reasonField}
                  value={reason}
                  required
                  aria-describedby={needReason === "org" ? "switch-reason-hint" : undefined}
                  onChange={(e) => {
                    setReason(e.target.value);
                    setNeedReason(null);
                  }}
                />
              </label>
              {needReason === "org" && (
                <p id="switch-reason-hint">Write a reason first. It is kept in the audit trail.</p>
              )}
              <button
                type="submit"
                // Resuming is the calm way back: the kit's secondary button; pausing keeps the accent,
                // as the kit's primary, so both are the kit's 44 px (C12's nits on #2794, #2833).
                className={buttonClass(turnTo === "off" ? "secondary" : "primary")}
                disabled={busy}
                aria-disabled={reason.trim() === "" ? true : undefined}
              >
                {/* R10-F6: the buttons say what pressing does, as the top bar does. */}
                {turnTo === "on" ? "Pause all agents" : "Resume agents"}
              </button>
            </form>
            <h3>Pause one key</h3>
            <p>
              Pausing one key refuses new proposals and execution tokens of that key only; the other
              keys of the workspace go on.
            </p>
            {keys.kind === "loading" && <Loading>Loading the keys…</Loading>}
            {keys.kind === "failed" && (
              <LoadFailed onRetry={readKeys}>
                Could not list the keys, so no key can be switched from here.
              </LoadFailed>
            )}
            {keys.kind === "ready" && chosen === undefined && (
              <EmptyState>
                <p>No key to switch.</p>
              </EmptyState>
            )}
            {chosen !== undefined && (
              <form
                className="lr-switch-form"
                noValidate
                onSubmit={(e) =>
                  void change(e, {
                    scope: "api_key",
                    api_key_id: chosen.id,
                    state: keyTurnTo,
                    reason: keyReason.trim(),
                  })
                }
              >
                <label>
                  Key
                  <select
                    value={chosen.id}
                    onChange={(e) => {
                      setKeyId(e.target.value);
                    }}
                  >
                    {offered.map((k) => (
                      <option key={k.id} value={k.id}>
                        {k.prefix} ({k.kind === "agent" ? (k.agent_name ?? "agent") : "human"}
                        {k.revoked_at === null ? "" : ", revoked"}):{" "}
                        {keyStates.get(k.id) === "on" ? "paused" : "not paused"}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Why this key (kept in the audit trail)
                  <input
                    ref={keyReasonField}
                    value={keyReason}
                    required
                    aria-describedby={needReason === "key" ? "switch-key-reason-hint" : undefined}
                    onChange={(e) => {
                      setKeyReason(e.target.value);
                      setNeedReason(null);
                    }}
                  />
                </label>
                {needReason === "key" && (
                  <p id="switch-key-reason-hint">
                    Write a reason first. It is kept in the audit trail.
                  </p>
                )}
                <button
                  type="submit"
                  disabled={busy}
                  aria-disabled={keyReason.trim() === "" ? true : undefined}
                >
                  {keyTurnTo === "on"
                    ? "Pause this key"
                    : chosen.revoked_at !== null
                      ? "Resume this key (it stays revoked)"
                      : "Resume this key"}
                </button>
              </form>
            )}
          </>
        )}
      </section>
      {alerts !== undefined && (
        <div hidden={!settled}>
          <AnomalyAlerts api={alerts} keys={keys} visible={settled} />
        </div>
      )}
    </section>
  );
}

/**
 * Who turned an `on` switch on, as the answer says (LEV-019 web spec §4.1): Levyrail by a rule,
 * or a person. No `set_by` (a row written before LEV-019) states nothing; an unknown value is
 * printed as sent.
 */
function setBy(s: { set_by?: string | null; rule?: string | null }): string {
  if (s.set_by === undefined || s.set_by === null || s.set_by === "") return "";
  if (s.set_by === "system")
    return ` Paused by Levyrail, by the rule ${
      s.rule === undefined || s.rule === null || s.rule === ""
        ? "not reported"
        : `${RULES[s.rule] ?? s.rule} (${s.rule})`
    }, not by a person.`;
  if (s.set_by === "person") return " Paused by a person.";
  return ` Set by: ${s.set_by}.`;
}
