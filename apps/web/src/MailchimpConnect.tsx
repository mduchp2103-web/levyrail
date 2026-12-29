import { ServiceMark } from "./ServiceMark.js";
import { type SyntheticEvent, useEffect, useId, useRef, useState } from "react";
import { ApiProblem, isDefiniteRefusal } from "./api.js";
import type { ConnectorAccount } from "./connectors.js";
import { refocus } from "./focus.js";
import {
  audienceIds,
  formProblem,
  GUARD_5,
  type MailchimpConnectApi,
} from "./mailchimp-connect.js";
import { buttonClass } from "./ui/Button.js";
import { Card } from "./ui/Card.js";
import "./mailchimp-connect.css";

const UNCLEAR =
  "No clear answer arrived, so Mailchimp may or may not be connected. The list below shows what the server has now.";

/** The server's answer to a connect, as a short sentence; the key is never part of it. */
export function mailchimpSentence(err: unknown): string {
  const p =
    isDefiniteRefusal(err) || (err instanceof ApiProblem && err.problem.status === 503)
      ? err.problem
      : null;
  if (p === null) return UNCLEAR;
  if (p.status === 404) return "Connecting Mailchimp is not available yet.";
  if (p.status === 503 && p.code === "provider_unavailable")
    return "Mailchimp did not answer. Nothing was stored; try again in a few minutes.";
  if (p.status === 503) return "Connecting Mailchimp is not available right now. Try again later.";
  if (p.status === 422 && p.code === "credential_refused")
    return "Mailchimp refused this key. Check that you copied all of it, including the part after the hyphen.";
  if (p.status === 409 && p.code === "connector_exists")
    return "Mailchimp is already connected. Revoke it first to connect it again.";
  if (p.status === 429) return "Too many connection attempts this hour. Try again later.";
  if (p.status === 403 && p.code === "insufficient_role")
    return "Only an owner or an admin can connect Mailchimp.";
  if (p.status === 403 && p.code === "account_locked") return "This organization is locked.";
  if (p.status === 403) return "Connect Mailchimp from your own signed-in dashboard.";
  if (p.status === 400) return "Mailchimp was not connected: check the key and the audience ids.";
  return `Mailchimp was not connected (${p.code}).`;
}

/**
 * The Mailchimp card of `/connections` (spec §6.6g). Shown only while the org has no live Mailchimp
 * account. The note of docs/connectors/mailchimp.md §5 guard 5 comes first, and connecting needs
 * the box that says it was read. The key field is emptied after every attempt, so the page never
 * shows it again. A connect whose outcome is unclear is never sent again by the page: the list is
 * read instead (hard rule 5).
 */
export function MailchimpConnect({
  connect,
  accounts,
  onSettled,
}: {
  /** Absent while the dashboard has no such call: then nothing is shown. */
  connect: MailchimpConnectApi["connectMailchimp"] | undefined;
  accounts: readonly ConnectorAccount[];
  /** Reads the list again after an attempt. */
  onSettled: () => void;
}) {
  const ids = {
    label: useId(),
    secret: useId(),
    audiences: useId(),
    audiencesHelp: useId(),
    note: useId(),
  };
  const [label, setLabel] = useState("Mailchimp");
  const [secret, setSecret] = useState("");
  const [audiences, setAudiences] = useState("");
  const [acknowledged, setAcknowledged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; ok: boolean } | null>(null);
  const messageEl = useRef<HTMLParagraphElement>(null);
  // A new answer takes the focus if the control that had it was lost (the button is disabled).
  useEffect(() => {
    if (message !== null) refocus(messageEl.current);
  }, [message]);

  if (connect === undefined) return null;
  const live = accounts.some((a) => a.provider === "mailchimp" && a.revoked_at === null);

  const say = (text: string, ok: boolean) => {
    setMessage({ text, ok });
  };

  async function submit(e: SyntheticEvent) {
    e.preventDefault();
    if (busy || connect === undefined) return;
    const problem = formProblem({ label, secret, audiences, acknowledged });
    if (problem !== null) {
      say(problem, false);
      return;
    }
    setBusy(true);
    setMessage(null);
    const body = {
      label: label.trim(),
      secret: secret.trim(),
      audience_ids: audienceIds(audiences),
      writes_acknowledged: true as const,
    };
    setSecret(""); // the key is not kept on the page once sent
    try {
      await connect(body);
      say("Connected: Mailchimp.", true);
    } catch (err) {
      say(mailchimpSentence(err), false);
    }
    setBusy(false);
    onSettled();
  }

  const result =
    message === null ? null : (
      <p
        ref={messageEl}
        tabIndex={-1}
        role={message.ok ? "status" : "alert"}
        className={message.ok ? "connectors-result" : undefined}
      >
        {message.text}
      </p>
    );
  if (live) return result; // connected: the card goes, the outcome stays until the next visit

  return (
    <div className="mailchimp-slot">
      <Card
        title={
          <>
            <ServiceMark service="mailchimp" />
            Connect Mailchimp
          </>
        }
        description="Paste an API key from your Mailchimp account and name the audiences an agent may draft for."
      >
        {/* The form opens on "Connect", as the other cards act on theirs (coordinator 8113982825
            item 4); its fields stay in the page, so what was typed survives a close. */}
        <details className="mailchimp-open">
          <summary className={buttonClass("primary")}>Connect Mailchimp</summary>
          <p id={ids.note} className="mailchimp-note">
            {GUARD_5}
          </p>
          <form className="mailchimp-form" onSubmit={(e) => void submit(e)} noValidate>
            <label htmlFor={ids.label}>Name</label>
            <input
              id={ids.label}
              type="text"
              autoComplete="off"
              maxLength={80}
              value={label}
              onChange={(e) => {
                setLabel(e.target.value);
              }}
            />
            <label htmlFor={ids.secret}>API key</label>
            <input
              id={ids.secret}
              type="password"
              autoComplete="off"
              spellCheck={false}
              placeholder="…-us21"
              value={secret}
              onChange={(e) => {
                setSecret(e.target.value);
              }}
            />
            <label htmlFor={ids.audiences}>Audience ids</label>
            <input
              id={ids.audiences}
              type="text"
              autoComplete="off"
              spellCheck={false}
              aria-describedby={ids.audiencesHelp}
              value={audiences}
              onChange={(e) => {
                setAudiences(e.target.value);
              }}
            />
            <span id={ids.audiencesHelp} className="mailchimp-help">
              Up to 20, separated by commas. Find them in Mailchimp under Audience, Settings.
            </span>
            <label className="mailchimp-ack">
              <input
                type="checkbox"
                aria-describedby={ids.note}
                checked={acknowledged}
                onChange={(e) => {
                  setAcknowledged(e.target.checked);
                }}
              />
              I read the note: this key can do more than Levyrail uses, including sending email.
            </label>
            <button type="submit" className={buttonClass("primary")} disabled={busy}>
              Connect Mailchimp
            </button>
          </form>
        </details>
        {result}
      </Card>
    </div>
  );
}
