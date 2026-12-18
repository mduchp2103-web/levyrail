import { type SyntheticEvent, useId, useLayoutEffect, useRef, useState } from "react";
import { ApiProblem, type ApiClient } from "./api.js";
import type { HumanCheck } from "./turnstile.js";

/**
 * `POST /public/plan-reservations` (api-spec §6.6c, ADR-022 §4): `planned`. Not a payment:
 * nothing is charged, nothing is promised and no e-mail is sent. The body is closed.
 */
const PLANS = [
  { value: "plan_1", label: "Plan 1" },
  { value: "plan_2", label: "Plan 2" },
  { value: "plan_3", label: "Plan 3" },
] as const;
type Plan = (typeof PLANS)[number]["value"];
/** The id of the consent sentence and privacy text below (the contract's `CONSENT_TEXT_VERSIONS`). */
const CONSENT_TEXT_VERSION = "plan-reservation-v1";
/** The approved privacy section this form summarises (served by the landing). */
const PRIVACY_URL = "https://levyrail.com/privacy#reserve";
/** ADR-022 §4, the consent sentence as approved (§7), verbatim. */
const CONSENT =
  "Levyrail may keep my email address, the plan I chose and my number of clients for up to 12 months, to ask me to confirm the address and then to write to me once about this plan. Nothing is charged and nothing is promised.";

type Field = "email" | "plan" | "clients" | "consent";
const FIELD_ERROR: Record<Field, string> = {
  email: "Enter an e-mail address with one @ and no blanks, like name@example.com.",
  plan: "Choose a plan.",
  clients: "Enter a whole number from 1 to 1000.",
  consent: "Tick the box to agree, or the place cannot be noted.",
};

/** The address rules of api-spec §6.2, as the contract's `normalizeEmail` checks them. */
function emailOk(raw: string): boolean {
  const e = raw.normalize("NFC").trim().toLowerCase();
  if (new TextEncoder().encode(e).length > 254 || /[\s\p{Cc}\p{Cf}]/u.test(e)) return false;
  const at = e.indexOf("@");
  return at > 0 && at === e.lastIndexOf("@") && at < e.length - 1;
}
const clientsOf = (raw: string): number | null => {
  const t = raw.trim();
  if (!/^[0-9]{1,4}$/.test(t)) return null;
  const n = Number(t);
  return n >= 1 && n <= 1000 ? n : null;
};

type Message = { readonly text: string; readonly alert: boolean; readonly focus: boolean };

/** What the page says after a send that did not get `202`. Never "noted", never "not noted". */
function refusal(err: unknown): string {
  if (err instanceof ApiProblem) {
    const { status, code } = err.problem;
    if (status === 400 && code === "turnstile_failed")
      return "Not sent: the human check did not pass. Please try again.";
    if (status === 400 && code === "validation_failed")
      return "Not sent: the server did not accept one of the values. Check the e-mail address and the number of clients, then try again.";
    if (status === 429) return "Not sent: too many attempts. Please try again later.";
    if (status === 503)
      return "Not sent: reservations are not available right now. Please try again later.";
  }
  // No answer, a timeout, a 5xx or a page that is not the API's: nothing is known.
  return "No clear answer arrived, so the place may not be noted. Please try again; sending the same reservation twice changes nothing.";
}

/**
 * "Reserve a place" for a paid plan (ADR-022 §4), for signed-out visitors. The answer is the same
 * for a new and for a known address, and so is what this page says.
 */
export function PlanReservationPage({
  client,
  humanCheck,
}: {
  client: ApiClient;
  humanCheck: HumanCheck;
}) {
  const id = useId();
  const [email, setEmail] = useState("");
  const [plan, setPlan] = useState<Plan | null>(null);
  const [clients, setClients] = useState("");
  const [consent, setConsent] = useState(false);
  const [errors, setErrors] = useState<Partial<Record<Field, string>>>({});
  const [message, setMessage] = useState<Message | null>(null);
  const [sending, setSending] = useState(false);
  const inFlight = useRef(false); // a second submit before React re-renders sends nothing
  const fields = useRef<Partial<Record<Field, HTMLElement | null>>>({});
  const messageRef = useRef<HTMLParagraphElement>(null);
  const focusField = useRef<Field | null>(null);

  useLayoutEffect(() => {
    const f = focusField.current;
    focusField.current = null;
    if (f !== null) fields.current[f]?.focus();
    else if (message?.focus) messageRef.current?.focus();
  }, [errors, message]);

  async function submit(e: SyntheticEvent) {
    e.preventDefault();
    if (inFlight.current) return;
    const n = clientsOf(clients);
    const found: Partial<Record<Field, string>> = {};
    if (!emailOk(email)) found.email = FIELD_ERROR.email;
    if (plan === null) found.plan = FIELD_ERROR.plan;
    if (n === null) found.clients = FIELD_ERROR.clients;
    if (!consent) found.consent = FIELD_ERROR.consent;
    const first = (["email", "plan", "clients", "consent"] as const).find((f) => f in found);
    setErrors(found);
    if (first !== undefined || plan === null || n === null) {
      focusField.current = first ?? null;
      setMessage({ text: "Not sent: check the marked fields.", alert: true, focus: false });
      return;
    }
    inFlight.current = true;
    setSending(true);
    setMessage(null);
    let token: string;
    try {
      // The API accepts a token only for the action of this route (ADR-022 §4); `magic_link` is refused.
      token = await humanCheck("plan_reservation");
    } catch {
      inFlight.current = false;
      setSending(false);
      setMessage({
        text: "Not sent: the human check did not finish. Please try again.",
        alert: true,
        focus: true,
      });
      return;
    }
    let said: Message;
    try {
      await client.request("POST", "/public/plan-reservations", {
        email,
        plan,
        clients: n,
        consent: true,
        consent_text_version: CONSENT_TEXT_VERSION,
        human_check: token,
      });
      said = {
        text: "Thanks. Your place is noted. Nothing is charged and no e-mail is sent now.",
        alert: false,
        focus: true,
      };
    } catch (err) {
      said = { text: refusal(err), alert: true, focus: true };
    }
    inFlight.current = false;
    setSending(false);
    setMessage(said);
  }

  /** Marks a field with its own error and ties the field to it. */
  const fault = (f: Field) => ({
    "aria-invalid": f in errors,
    "aria-describedby": f in errors ? `${id}-${f}` : undefined,
  });
  const fieldError = (f: Field) =>
    errors[f] !== undefined && (
      <p className="field-error" id={`${id}-${f}`}>
        {errors[f]}
      </p>
    );

  return (
    <main>
      <h1>Reserve a place on a paid plan</h1>
      <p>
        Tell us which plan you would want. This is not a payment and not a promise: nothing is
        charged, and no e-mail is sent now.
      </p>
      <form className="reserve-form" noValidate onSubmit={(e) => void submit(e)}>
        <label>
          E-mail
          <input
            type="email"
            autoComplete="email"
            value={email}
            ref={(el) => {
              fields.current.email = el;
            }}
            onChange={(e) => {
              setEmail(e.target.value);
            }}
            {...fault("email")}
          />
        </label>
        {fieldError("email")}
        <fieldset>
          <legend>Plan</legend>
          {PLANS.map((p, i) => (
            <label key={p.value}>
              <input
                type="radio"
                name={`${id}-plan`}
                value={p.value}
                checked={plan === p.value}
                ref={
                  i === 0
                    ? (el) => {
                        fields.current.plan = el;
                      }
                    : undefined
                }
                onChange={() => {
                  setPlan(p.value);
                }}
                {...fault("plan")}
              />{" "}
              {p.label}
            </label>
          ))}
          {fieldError("plan")}
        </fieldset>
        <label>
          Number of clients
          <input
            type="number"
            inputMode="numeric"
            min={1}
            max={1000}
            step={1}
            value={clients}
            ref={(el) => {
              fields.current.clients = el;
            }}
            onChange={(e) => {
              setClients(e.target.value);
            }}
            {...fault("clients")}
          />
        </label>
        {fieldError("clients")}
        <label>
          <input
            type="checkbox"
            checked={consent}
            ref={(el) => {
              fields.current.consent = el;
            }}
            onChange={(e) => {
              setConsent(e.target.checked);
            }}
            {...fault("consent")}
          />{" "}
          {CONSENT}
        </label>
        {fieldError("consent")}
        {/* A summary of the approved privacy section (ADR-022 §7), linked in full below. */}
        <p>
          Privacy: the human check (Cloudflare Turnstile) sends your IP address to Cloudflare.
          Levyrail keeps the email address, plan, number of clients, which wording you were shown
          and when, for up to 12 months. To limit abuse it keeps a one-way code made from your IP
          address and one made from your email address for at most three days. Database backups keep
          a deleted row until they expire. <a href={PRIVACY_URL}>How we handle a reservation</a>
        </p>
        <div id="human-check" />
        <button type="submit" disabled={sending}>
          Reserve a place
        </button>
      </form>
      {/* Not a live region itself: the line inside is one (alert or status), so it is said once. */}
      <div data-region="reservation-status">
        {message !== null && (
          <p role={message.alert ? "alert" : "status"} ref={messageRef} tabIndex={-1}>
            {message.text}
          </p>
        )}
      </div>
    </main>
  );
}
