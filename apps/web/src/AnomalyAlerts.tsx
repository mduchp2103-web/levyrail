import {
  type SyntheticEvent,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { refocus } from "./focus.js";
import {
  type AnomalyAlert,
  type AnomalyAlertList,
  type AnomalyApi,
  type AnomalySettings,
  parseThreshold,
  type SetAnomalySettings,
} from "./anomaly.js";
import { isDefiniteRefusal } from "./api.js";
import { formatMicros } from "./money.js";
import { utcText } from "./ui/Time.js";
import type { ApiKey } from "./planned-account.js";
import { Loading, LoadFailed } from "./PageState.js";
import { EmptyState } from "./EmptyState.js";

type Loaded<T> =
  { readonly kind: "loading" | "failed" } | { readonly kind: "ready"; readonly value: T };

const NOT_REPORTED = "not reported";
export const RULES: Readonly<Record<string, string>> = {
  spend_rate: "Spending fast",
  failure_burst: "Many failures",
  overage: "An operation cost more than its hold",
};

/** Any value as stored; null, missing or empty is "not reported", never a guess. */
const shown = (v: string | number | null | undefined): string =>
  v === null || v === undefined || v === "" ? NOT_REPORTED : String(v);

/** Exact money from micro-units; a value `formatMicros` rejects is printed as sent. */
const money = (micros: unknown): string =>
  typeof micros === "string" && micros !== ""
    ? (formatMicros(micros) ?? micros)
    : typeof micros === "number"
      ? `${String(micros)} (sent as a number)`
      : NOT_REPORTED;

/** A key as the switch selector above writes it; a key not in the list is its raw id. */
export function keyLabel(id: string, keys: Loaded<readonly ApiKey[]>): string {
  const k = keys.kind === "ready" ? keys.value.find((x) => x.id === id) : undefined;
  if (k === undefined) return id;
  const who = k.kind === "agent" ? (k.agent_name ?? "agent") : "human";
  return `${k.prefix} (${who}${k.revoked_at === null ? "" : ", revoked"})`;
}

function currencyOf(a: AnomalyAlert): string {
  const c = (a.budget as { currency?: unknown } | null | undefined)?.currency;
  return typeof c === "string" && c !== "" ? c : "currency not reported";
}

function subject(a: AnomalyAlert, keys: Loaded<readonly ApiKey[]>): string {
  if (
    a.rule === "failure_burst" ||
    (a.rule !== "spend_rate" && a.rule !== "overage" && a.api_key_id)
  )
    return typeof a.api_key_id === "string" && a.api_key_id !== ""
      ? `Key ${keyLabel(a.api_key_id, keys)}`
      : `Key ${NOT_REPORTED}`;
  if (a.rule !== "spend_rate" && a.rule !== "overage" && (a.budget ?? null) === null)
    return "Subject not reported";
  return `Budget in ${currencyOf(a)}`;
}

/** A stored instant as people read it ("1 Dec 2026, 09:40 UTC"); missing is "not reported". */
const instant = (v: string | null | undefined): string =>
  v === null || v === undefined || v === "" ? NOT_REPORTED : utcText(v);

function counted(a: AnomalyAlert): string {
  const at = `at ${instant(a.recorded_at)}`;
  const window = `window ${instant(a.window_start)} to ${instant(a.window_end)}`;
  if (a.rule === "spend_rate") {
    const cur = currencyOf(a);
    const spend = a.spend as
      { observed_micros?: unknown; limit_micros?: unknown } | null | undefined;
    const observed =
      spend === null || spend === undefined
        ? NOT_REPORTED
        : `${money(spend.observed_micros)} ${cur}`;
    const limit =
      spend === null || spend === undefined ? NOT_REPORTED : `${money(spend.limit_micros)} ${cur}`;
    return `Observed ${observed} ${at}, limit ${limit}, threshold ${shown(a.threshold)} %, ${window}.`;
  }
  // The count of a failure burst is failed actions; what `observed` counts for another rule is
  // not said by the contract, so it stays a bare number.
  const unit = a.rule === "failure_burst" ? " failed actions" : "";
  return `Observed ${shown(a.observed)}${unit} ${at}, threshold ${shown(a.threshold)}, ${window}.`;
}

function outcome(a: AnomalyAlert, keys: Loaded<readonly ApiKey[]>): string {
  const s = a.kill_switch as { scope?: unknown; api_key_id?: unknown } | null | undefined;
  if (s !== null && s !== undefined) {
    const scope =
      s.scope === "org"
        ? "this workspace"
        : s.scope === "api_key"
          ? `key ${typeof s.api_key_id === "string" && s.api_key_id !== "" ? keyLabel(s.api_key_id, keys) : NOT_REPORTED}`
          : typeof s.scope === "string" && s.scope !== ""
            ? s.scope
            : NOT_REPORTED;
    return `Levyrail turned a kill switch on for ${scope}. Only a person turns it off, with the switch control above.`;
  }
  if (a.rule === "overage")
    return "When this alert was recorded, the budget was blocked by the ledger because an operation cost more than its hold. See Budget for the budget now. No switch was turned on.";
  return "This alert did not turn a switch on. See the switch status above.";
}

interface Form {
  spendEnabled: boolean;
  spendThreshold: string;
  spendAuto: boolean;
  failEnabled: boolean;
  failThreshold: string;
  failAuto: boolean;
  overageEnabled: boolean;
}
const formOf = (s: AnomalySettings): Form => ({
  spendEnabled: s.spend_rate.enabled,
  spendThreshold: String(s.spend_rate.threshold),
  spendAuto: s.spend_rate.auto_switch === "on",
  failEnabled: s.failure_burst.enabled,
  failThreshold: String(s.failure_burst.threshold),
  failAuto: s.failure_burst.auto_switch === "on",
  overageEnabled: s.overage.enabled,
});
const sourceText = (source: string) =>
  source === "default" ? "default value" : source === "set" ? "set by your workspace" : source;
const onOff = (b: boolean) => (b ? "on" : "off");

/**
 * The alert list and the anomaly settings (LEV-019 web spec). An alert is a count over rows
 * Levyrail holds; the page names no cause and never says that all is well. The settings shown are
 * always the server's: after every save, also one whose answer was lost, they are read again.
 */
export function AnomalyAlerts({
  api,
  keys,
  visible = true,
}: {
  api: AnomalyApi;
  keys: Loaded<readonly ApiKey[]>;
  /**
   * False while the page holds this section back (it reads at once, but is shown later). A failed
   * read is then inserted only once shown, so that its alert is announced.
   */
  visible?: boolean;
}) {
  const [alerts, setAlerts] = useState<Loaded<AnomalyAlertList>>({ kind: "loading" });
  const [settings, setSettings] = useState<Loaded<AnomalySettings>>({ kind: "loading" });
  const [form, setForm] = useState<Form | null>(null);
  const [message, setMessage] = useState<{ text: string; alert: boolean } | null>(null);
  const spendNote = useId();
  const failNote = useId();
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const latestAlerts = useRef(0);
  const latestSettings = useRef(0);
  /** Bumped when `api` changes: a save of the previous api must not touch this one's screen. */
  const generation = useRef(0);
  // Keyboard focus (WCAG 2.4.3): a save leaves its button disabled (nothing is changed any more),
  // which drops the focus. The answer takes it, which also has it read out.
  const messageRef = useRef<HTMLParagraphElement>(null);
  useLayoutEffect(() => {
    if (message !== null) refocus(messageRef.current);
  }, [message]);

  const readAlerts = useCallback(() => {
    const mine = ++latestAlerts.current;
    setAlerts({ kind: "loading" });
    api.listAnomalyAlerts().then(
      (value) => {
        if (mine === latestAlerts.current) setAlerts({ kind: "ready", value });
      },
      () => {
        if (mine === latestAlerts.current) setAlerts({ kind: "failed" });
      },
    );
  }, [api]);
  /**
   * `reset` puts the stored values in the form (a first read); after a save the form keeps what
   * was typed and the values last read stay on screen until the new answer lands. Resolves true
   * when this read's answer is the one shown.
   */
  const readSettings = useCallback(
    (reset: boolean): Promise<boolean> => {
      const mine = ++latestSettings.current;
      if (reset) setSettings({ kind: "loading" });
      return api.getAnomalySettings().then(
        (value) => {
          if (mine !== latestSettings.current) return false;
          setSettings({ kind: "ready", value });
          if (reset) setForm(formOf(value));
          return true;
        },
        () => {
          if (mine === latestSettings.current) setSettings({ kind: "failed" });
          return false;
        },
      );
    },
    [api],
  );
  useEffect(() => {
    generation.current += 1;
    setForm(null);
    setMessage(null);
    readAlerts();
    void readSettings(true);
  }, [readAlerts, readSettings]);

  const stored = settings.kind === "ready" ? settings.value : null;
  const spend = form === null ? null : parseThreshold(form.spendThreshold, "percent");
  const fail = form === null ? null : parseThreshold(form.failThreshold, "count");
  const body: SetAnomalySettings | null =
    form !== null && spend !== null && fail !== null && "whole" in spend && "whole" in fail
      ? {
          spend_rate: {
            enabled: form.spendEnabled,
            threshold: spend.whole,
            auto_switch: form.spendAuto ? "on" : "off",
          },
          failure_burst: {
            enabled: form.failEnabled,
            threshold: fail.whole,
            auto_switch: form.failAuto ? "on" : "off",
          },
          overage: { enabled: form.overageEnabled },
        }
      : null;
  const changed =
    body !== null &&
    stored !== null &&
    (body.spend_rate.enabled !== stored.spend_rate.enabled ||
      body.spend_rate.threshold !== stored.spend_rate.threshold ||
      body.spend_rate.auto_switch !== stored.spend_rate.auto_switch ||
      body.failure_burst.enabled !== stored.failure_burst.enabled ||
      body.failure_burst.threshold !== stored.failure_burst.threshold ||
      body.failure_burst.auto_switch !== stored.failure_burst.auto_switch ||
      body.overage.enabled !== stored.overage.enabled);

  async function save(e: SyntheticEvent) {
    e.preventDefault();
    if (sending.current || body === null || !changed) return;
    sending.current = true;
    const mine = generation.current;
    setBusy(true);
    setMessage(null);
    let said: { text: string; alert: boolean };
    try {
      await api.setAnomalySettings(body);
      said = { text: "Settings saved.", alert: false };
    } catch (err) {
      // Only a 4xx refusal says nothing changed. A 503 `service_unavailable` is not enough: the
      // API's time budget answers it too while the save may still commit (hard rule 5).
      said = isDefiniteRefusal(err)
        ? { text: `Settings not changed (${err.problem.code}).`, alert: true }
        : {
            text: "No clear answer arrived, so the settings may or may not have changed.",
            alert: true,
          };
    }
    if (mine !== generation.current) {
      sending.current = false;
      setBusy(false);
      return;
    }
    const read = await readSettings(false);
    setMessage({
      text: `${said.text} ${read ? "The values shown are what the server has now." : "The settings could not be read again, so check them before you save."}`,
      alert: said.alert || !read,
    });
    sending.current = false;
    setBusy(false);
  }

  const set = (change: Partial<Form>) => {
    setForm((f) => (f === null ? f : { ...f, ...change }));
    setMessage(null);
  };
  const off =
    stored === null
      ? []
      : [
          ...(stored.spend_rate.enabled ? [] : ["Spending fast"]),
          ...(stored.failure_burst.enabled ? [] : ["Many failures"]),
          ...(stored.overage.enabled ? [] : ["An operation cost more than its hold"]),
        ];

  return (
    <section aria-labelledby="alerts-title" className="lr-card section-card">
      <h2 id="alerts-title">Alerts</h2>
      <p>
        An alert counts rows Levyrail holds against a threshold. It does not say why, and a rule
        that is off gives no alert. Times are in UTC.
      </p>
      {off.length > 0 && <p>Rules that are off, so they give no alert: {off.join(", ")}.</p>}
      {alerts.kind === "loading" && <Loading>Loading the alerts…</Loading>}
      {alerts.kind === "failed" && visible && (
        <LoadFailed onRetry={readAlerts}>Could not load the alerts.</LoadFailed>
      )}
      {alerts.kind === "ready" && alerts.value.data.length === 0 && (
        <EmptyState>
          <p>No alerts in the list.</p>
        </EmptyState>
      )}
      {alerts.kind === "ready" && alerts.value.data.length > 0 && (
        <ul aria-label="Alert list">
          {alerts.value.data.map((a) => (
            <li key={a.id}>
              <strong>{RULES[a.rule] ?? shown(a.rule)}</strong>: {subject(a, keys)}. {counted(a)}{" "}
              {outcome(a, keys)}
            </li>
          ))}
        </ul>
      )}
      {alerts.kind === "ready" && alerts.value.more && <p>Older alerts exist.</p>}

      <h3>Alert settings</h3>
      {settings.kind === "loading" && <Loading>Reading the settings…</Loading>}
      {settings.kind === "failed" && visible && (
        <LoadFailed onRetry={() => void readSettings(form === null)}>
          Could not read the settings, so they are not shown.
        </LoadFailed>
      )}
      {message !== null && (
        <p role={message.alert ? "alert" : "status"} ref={messageRef} tabIndex={-1}>
          {message.text}
        </p>
      )}
      {stored !== null && (
        <p data-testid="stored-settings">
          Stored now: Spending fast {onOff(stored.spend_rate.enabled)}, threshold{" "}
          {stored.spend_rate.threshold} %, stop automatically {stored.spend_rate.auto_switch} (
          {sourceText(stored.spend_rate.source)}); Many failures{" "}
          {onOff(stored.failure_burst.enabled)}, threshold {stored.failure_burst.threshold}, stop
          automatically {stored.failure_burst.auto_switch} (
          {sourceText(stored.failure_burst.source)}
          ); cost above its hold {onOff(stored.overage.enabled)} (
          {sourceText(stored.overage.source)}
          ).{stored.updated_at === null ? "" : ` Last saved ${stored.updated_at} UTC.`}
        </p>
      )}
      {stored !== null && form !== null && (
        <form onSubmit={(e) => void save(e)}>
          <fieldset>
            <legend>Spending fast</legend>
            <label className="tap-row">
              <input
                type="checkbox"
                checked={form.spendEnabled}
                onChange={(e) => {
                  set({ spendEnabled: e.target.checked });
                }}
              />{" "}
              Spending fast: on
            </label>
            <label>
              Spending fast: threshold, in % of the budget
              <input
                inputMode="numeric"
                aria-invalid={spend !== null && "reason" in spend}
                aria-describedby={spend !== null && "reason" in spend ? spendNote : undefined}
                value={form.spendThreshold}
                onChange={(e) => {
                  set({ spendThreshold: e.target.value });
                }}
              />
            </label>
            {spend !== null && "reason" in spend && <p id={spendNote}>{spend.reason}</p>}
            <label className="tap-row">
              <input
                type="checkbox"
                checked={form.spendAuto}
                onChange={(e) => {
                  set({ spendAuto: e.target.checked });
                }}
              />{" "}
              Spending fast: stop automatically (turns on the switch of the whole workspace, every
              key)
            </label>
          </fieldset>
          <fieldset>
            <legend>Many failures</legend>
            <label className="tap-row">
              <input
                type="checkbox"
                checked={form.failEnabled}
                onChange={(e) => {
                  set({ failEnabled: e.target.checked });
                }}
              />{" "}
              Many failures: on
            </label>
            <label>
              Many failures: threshold, a count of failures
              <input
                inputMode="numeric"
                aria-invalid={fail !== null && "reason" in fail}
                aria-describedby={fail !== null && "reason" in fail ? failNote : undefined}
                value={form.failThreshold}
                onChange={(e) => {
                  set({ failThreshold: e.target.value });
                }}
              />
            </label>
            {fail !== null && "reason" in fail && <p id={failNote}>{fail.reason}</p>}
            <label className="tap-row">
              <input
                type="checkbox"
                checked={form.failAuto}
                onChange={(e) => {
                  set({ failAuto: e.target.checked });
                }}
              />{" "}
              Many failures: stop automatically (turns on the switch of one API key)
            </label>
          </fieldset>
          <fieldset>
            <legend>An operation cost more than its hold</legend>
            <label className="tap-row">
              <input
                type="checkbox"
                checked={form.overageEnabled}
                onChange={(e) => {
                  set({ overageEnabled: e.target.checked });
                }}
              />{" "}
              Cost above its hold: on
            </label>
            <p>This rule never stops anything by itself; the ledger blocks the budget.</p>
          </fieldset>
          <p>
            All rules are saved together. Another person's save made at the same time can be
            replaced by yours.
          </p>
          <button type="submit" disabled={busy || body === null || !changed}>
            Save the alert settings
          </button>
        </form>
      )}
    </section>
  );
}
