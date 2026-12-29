import { type SyntheticEvent, useCallback, useEffect, useId, useRef, useState } from "react";
import { isDefiniteRefusal } from "./api.js";
import { AGENT_NAME_PATTERN, listAllApiKeys, looksLikeKey } from "./planned-account.js";
import type { AccountApi, ApiKey, CreatedApiKey, NewApiKey } from "./planned-account.js";
import { refocus } from "./focus.js";
import { setLeaveCheck } from "./router.js";
import { utcText } from "./ui/Time.js";
import { LoadFailed, Loading } from "./PageState.js";
import { EmptyState } from "./EmptyState.js";
import { SecretKey } from "./SecretKey.js";
import { buttonClass } from "./ui/Button.js";
import { Field } from "./v3/parts.js";

type Api = Pick<AccountApi, "listApiKeys" | "createApiKey" | "revokeApiKey">;
type Load = "loading" | "ready" | "failed";

export const KEY_LEAVE_QUESTION =
  "This key is shown only once. If you leave now, it cannot be shown again. Leave anyway?";

/**
 * API keys of the signed-in org (ADR-005 §2.9). A new key's secret is in the create answer only:
 * it is kept in this component's memory until the user dismisses it, never in browser storage,
 * and it cannot be shown again. Creating is not idempotent, so a create whose answer was lost is
 * not sent again: the list is reloaded and the user decides.
 */
/** The revoke question's sentence for an agent key (C9's words). */
const REVOKE_AGENT_KEY =
  "Requests with this key are refused at once, and the actions it proposed that have not started are cancelled. Check the Actions list afterwards. This cannot be undone.";

/** "23 h 59 min" / "12 min": how long until `at` (ADR-005 §10 item 6); never negative. */
function untilText(at: string, from: Date): string {
  const minutes = Math.max(1, Math.ceil((Date.parse(at) - from.getTime()) / 60_000));
  return minutes >= 60
    ? `${String(Math.floor(minutes / 60))} h ${String(minutes % 60)} min`
    : `${String(minutes)} min`;
}

export function ApiKeys({
  api,
  confirmLeave = (question: string) => window.confirm(question),
  now = () => new Date(),
}: {
  api: Api;
  confirmLeave?: (question: string) => boolean;
  now?: () => Date;
}) {
  const [keys, setKeys] = useState<readonly ApiKey[]>([]);
  const [load, setLoad] = useState<Load>("loading");
  const [kind, setKind] = useState<"agent" | "human">("agent");
  const [agentName, setAgentName] = useState("sample-agent");
  const [sandbox, setSandbox] = useState(false);
  const sandboxHint = useId();
  const [created, setCreated] = useState<CreatedApiKey | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const latest = useRef(0);
  // Where the focus goes when the control that had it is gone (keyboard, WCAG 2.4.3).
  const title = useRef<HTMLHeadingElement>(null);
  const dialog = useRef<HTMLParagraphElement>(null);
  const notice = useRef<HTMLParagraphElement>(null);

  // While a new key's secret is on the page: a link asks first, and so does closing the tab (the
  // webhook page does the same, walk 13, W13-1).
  const holding = created !== null;
  useEffect(() => {
    if (!holding) return;
    setLeaveCheck(() => confirmLeave(KEY_LEAVE_QUESTION));
    const onUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    window.addEventListener("beforeunload", onUnload);
    return () => {
      setLeaveCheck(null);
      window.removeEventListener("beforeunload", onUnload);
    };
  }, [holding, confirmLeave]);

  const reload = useCallback(() => {
    const mine = ++latest.current;
    return listAllApiKeys(api).then(
      (all) => {
        if (mine !== latest.current) return;
        setKeys(all);
        setLoad("ready");
      },
      () => {
        if (mine === latest.current) setLoad("failed");
      },
    );
  }, [api]);
  useEffect(() => {
    void reload();
    // An answer that lands after the page has gone is dropped: setting state then would reach for
    // a window that may no longer exist (a test's torn-down jsdom, C11 run 51778758381).
    return () => {
      latest.current++;
    };
  }, [reload]);
  // Where the focus goes once a create or revoke has settled and the page shows its answer: a
  // refusal or an unclear answer takes it, else the title (the pressed control is gone or disabled).
  const settled = useRef(false);
  useEffect(() => {
    if (busy || !settled.current) return;
    settled.current = false;
    refocus(notice.current ?? title.current);
  }, [busy]);

  async function create(e: SyntheticEvent) {
    e.preventDefault();
    // A key pasted into the name (R10-F10): not sent, and taken off the screen.
    if (kind === "agent" && looksLikeKey(agentName)) {
      setAgentName("");
      setCreated(null);
      setMessage(
        "That looks like an API key, not an agent name, so it was not sent. Type a name for the agent.",
      );
      settled.current = true;
      return;
    }
    // `sandbox` is sent only when ticked: absent is a real key (ADR-014 §2.1).
    const body: NewApiKey =
      kind === "agent"
        ? { kind, agent_name: agentName.trim(), ...(sandbox ? { sandbox: true as const } : {}) }
        : { kind };
    setBusy(true);
    setMessage(null);
    setCreated(null);
    try {
      setCreated(await api.createApiKey(body));
      setSandbox(false); // the next key starts as a real key
    } catch (err) {
      const code = isDefiniteRefusal(err) ? err.problem.code : null;
      setMessage(
        code === null
          ? "No clear answer arrived, so a key may have been created. Check the list below and revoke any key you do not recognise."
          : code === "key_limit_reached"
            ? "This workspace has the maximum number of live keys. A live key is one that is not revoked: revoke a key you no longer use, then create the new one."
            : code === "validation_failed" && body.kind === "human"
              ? "The human key was not created: the API refused the request (validation_failed). Human keys may not be available in this workspace yet."
              : code === "validation_failed"
                ? "The agent name may hold letters, digits, dot, underscore and hyphen (at most 63 characters, starting with a letter or digit)."
                : `The key was not created (${code}).`,
      );
    }
    await reload();
    settled.current = true;
    setBusy(false);
  }

  async function revoke(id: string) {
    setBusy(true);
    setMessage(null);
    setConfirming(null);
    try {
      await api.revokeApiKey(id);
    } catch (err) {
      setMessage(
        isDefiniteRefusal(err)
          ? `The key was not revoked (${err.problem.code}).`
          : "No clear answer arrived, so the key may or may not be revoked. Its state below is what the server has now.",
      );
    }
    await reload();
    settled.current = true;
    setBusy(false);
  }

  const toConfirm = keys.find((k) => k.id === confirming && k.revoked_at === null);
  function keepKey() {
    setConfirming(null);
    title.current?.focus(); // the question and its buttons go away
  }
  // The question opens above the list and the Revoke button that was pressed is disabled.
  const asking = toConfirm?.id;
  useEffect(() => {
    if (asking !== undefined) dialog.current?.focus();
  }, [asking]);
  // Loaded and no key: the empty state only, never a header-only table under it.
  const empty = load === "ready" && keys.length === 0;

  return (
    <section>
      <h1 id="keys-title" ref={title} tabIndex={-1}>
        API keys
      </h1>
      {created !== null && (
        <div role="status">
          <p>
            Copy this key now. It is shown once and cannot be shown again; if you lose it, revoke it
            and create another.
          </p>
          {created.sandbox === true && <p>This is a sandbox key.</p>}
          <SecretKey secret={created.key} />
          <button
            type="button"
            onClick={() => {
              setCreated(null);
              title.current?.focus(); // this button goes away
            }}
          >
            I have copied it
          </button>
        </div>
      )}
      <form onSubmit={(e) => void create(e)}>
        <Field label="Kind">
          {(field) => (
            <select
              {...field}
              value={kind}
              onChange={(e) => {
                setKind(e.target.value === "human" ? "human" : "agent");
                setSandbox(false);
              }}
            >
              <option value="agent">Agent key (propose and execute)</option>
              <option value="human">Human key (approve, policy, kill switch)</option>
            </select>
          )}
        </Field>
        {kind === "agent" && (
          <Field label="Agent name">
            {(field) => (
              <input
                {...field}
                value={agentName}
                required
                // The name is trimmed before it is sent, so the browser may accept spaces around it.
                pattern={`\\s*(?:${AGENT_NAME_PATTERN})\\s*`}
                title="Letters, digits, dot, underscore and hyphen; starts with a letter or digit; at most 63 characters."
                onChange={(e) => {
                  setAgentName(e.target.value);
                }}
              />
            )}
          </Field>
        )}
        {kind === "agent" && (
          <>
            <label className="tap-row">
              <input
                type="checkbox"
                checked={sandbox}
                aria-describedby={sandboxHint}
                onChange={(e) => {
                  setSandbox(e.target.checked);
                }}
              />
              Sandbox key
            </label>
            <p id={sandboxHint}>
              Its actions are charged to a separate sandbox budget, may only be http.request or
              custom.* types, get no chat prompt, and cannot see the agent&apos;s real actions. Its
              receipts cannot be made public. It cannot be changed later.
            </p>
          </>
        )}
        {/* A new create would replace the secret on the screen, which cannot be shown again. */}
        <button
          type="submit"
          className={buttonClass("primary")}
          disabled={busy || created !== null}
        >
          Create key
        </button>
      </form>
      {toConfirm !== undefined && (
        // Away from the Revoke button, so the second click of a double click cannot confirm.
        // Its words are its description, so a screen reader says what revoking does, not only
        // "Confirm revoke"; Escape keeps the key, as "Keep the key" does (C12 on #2800).
        <p
          role="alertdialog"
          aria-label="Confirm revoke"
          aria-describedby="revoke-words"
          ref={dialog}
          tabIndex={-1}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              keepKey();
            }
          }}
        >
          <span id="revoke-words">
            Revoke {toConfirm.prefix}… (
            {toConfirm.kind === "agent" ? toConfirm.agent_name : "human key"})?{" "}
            {/* ADR-005 §19: the revoke route cancels the not-started actions an agent key proposed,
                as far as it can in one request; a human key proposes none, so its sentence is
                unchanged. */}
            {toConfirm.kind === "agent"
              ? REVOKE_AGENT_KEY
              : "Requests with this key are refused at once. This cannot be undone."}
          </span>{" "}
          <button
            type="button"
            data-variant="danger"
            disabled={busy}
            onClick={() => void revoke(toConfirm.id)}
          >
            Confirm: revoke {toConfirm.prefix}
          </button>{" "}
          <button type="button" onClick={keepKey}>
            Keep the key
          </button>
        </p>
      )}
      {message !== null && (
        <p role="alert" tabIndex={-1} ref={notice}>
          {message}
        </p>
      )}
      {load === "loading" && <Loading />}
      {load === "failed" && (
        <LoadFailed
          onRetry={() => {
            setLoad("loading");
            void reload();
          }}
        >
          Could not load the keys.
        </LoadFailed>
      )}
      {empty && (
        <EmptyState>
          <p>No keys yet.</p>
          <p>A key&apos;s secret is shown once, when you create it.</p>
        </EmptyState>
      )}
      {!empty && (
        <table tabIndex={0} aria-labelledby="keys-title">
          <thead>
            <tr>
              <th>Key</th>
              <th>Kind</th>
              <th>Agent or user</th>
              <th>Scopes</th>
              <th>Created</th>
              <th>State</th>
            </tr>
          </thead>
          <tbody>
            {(load === "failed" ? [] : keys).map((k) => (
              <tr key={k.id}>
                <td>{k.prefix}…</td>
                <td>
                  {k.kind}
                  {k.sandbox === true && (
                    <>
                      {" · "}
                      <strong>SANDBOX</strong>
                    </>
                  )}
                </td>
                <td>{k.kind === "agent" ? k.agent_name : k.user?.display_name}</td>
                <td>{k.scopes.join(", ")}</td>
                <td>{utcText(k.created_at)}</td>
                <td>
                  {k.revoked_at !== null ? (
                    `revoked ${utcText(k.revoked_at)}`
                  ) : (
                    <>
                      {k.expires_at != null && (
                        <p>
                          {Date.parse(k.expires_at) <= now().getTime()
                            ? `expired ${utcText(k.expires_at)}`
                            : `expires in ${untilText(k.expires_at, now())}`}
                        </p>
                      )}
                      {/* An expired key is not revoked and has nothing left to revoke (ADR-005 §10). */}
                      {(k.expires_at == null || Date.parse(k.expires_at) > now().getTime()) && (
                        <button
                          type="button"
                          disabled={busy || confirming !== null}
                          onClick={() => {
                            setConfirming(k.id);
                          }}
                        >
                          Revoke
                        </button>
                      )}
                    </>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
