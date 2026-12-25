import { type SyntheticEvent, useEffect, useRef, useState } from "react";
import { ApiProblem, RequestTimeout, type ApiClient } from "./api.js";
import { isSignedIn, type SignedIn } from "./Callback.js";
import type { HumanCheck } from "./turnstile.js";

/**
 * The sign-in code (ADR-005b) is drawn only in a build made with `VITE_LEVYRAIL_SIGNIN_CODE=1`,
 * set by hand in the same step as the API's `LEVYRAIL_SIGNIN_CODE_ENABLED=true` (C2, ops #5
 * 8069500760). Absent, or anything but "1": no field, and nothing else on the page changes.
 */
const CODE_BUILT = import.meta.env.VITE_LEVYRAIL_SIGNIN_CODE === "1";

/** What the page says to each answer of the code's verify (C9 8069563050). */
export const CODE_WORDS = {
  invalid:
    "That code did not work. It may be old or already used: check the newest e-mail, or use its link.",
  malformed: "Type the six digits from the e-mail.",
  locked: "This account is locked. Contact support.",
  limited: "Too many tries. Wait a moment, or use the link in the e-mail.",
  off: "Use the link in the e-mail.",
  // No answer, a 5xx or a proxy's page: the outcome is not known, so never "wrong code".
  unknown: "We could not confirm the sign-in. Try the code again, or use the link.",
} as const;

function codeWords(err: unknown): string {
  if (err instanceof RequestTimeout || !(err instanceof ApiProblem)) return CODE_WORDS.unknown;
  const { code, status } = err.problem;
  if (code === "invalid_code") return CODE_WORDS.invalid;
  if (code === "validation_failed") return CODE_WORDS.malformed;
  if (code === "account_locked") return CODE_WORDS.locked;
  if (status === 429) return CODE_WORDS.limited;
  if (status === 404) return CODE_WORDS.off;
  return CODE_WORDS.unknown;
}

type State = "idle" | "sending" | "sent" | "error";

/**
 * Sign-in and sign-up are one form (ADR-005 §2.1). The answer never says whether the address has
 * an account: success always reads "check your e-mail".
 */
export function SignIn({
  api,
  humanCheck,
  onAttempt,
  onSignedIn,
  codeEnabled = CODE_BUILT,
}: {
  api: ApiClient;
  humanCheck: HumanCheck;
  /** Called when the person asks for a link: whatever an earlier try said is no longer current. */
  onAttempt?: () => void;
  /** A session from the code: the same next step as the link's callback. Without it, no field. */
  onSignedIn?: (session: SignedIn) => void;
  /** Whether this build draws the code field; tests pass it, the app takes the build flag. */
  codeEnabled?: boolean;
}) {
  const [email, setEmail] = useState("");
  const [state, setState] = useState<State>("idle");
  const [message, setMessage] = useState("");
  // The pressed button goes away (sent) or stays disabled (error): the answer takes the focus, so
  // a keyboard or screen reader user hears it (WCAG 2.4.3, 4.1.3) instead of landing on <body>.
  const answer = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (state === "sent" || state === "error") answer.current?.focus();
  }, [state]);

  // The code of the e-mail: held here only (never stored, never in a URL), cleared on success.
  const [code, setCode] = useState("");
  const [codeState, setCodeState] = useState<"idle" | "sending" | "error" | "off">("idle");
  const [codeMessage, setCodeMessage] = useState("");
  const codeAnswer = useRef<HTMLParagraphElement>(null);
  const codeField = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (codeState === "off") codeAnswer.current?.focus();
    // A refusal leaves the field: it keeps the focus, and the alert is read out (C9 8069563050).
    if (codeState === "error") codeField.current?.focus();
  }, [codeState, codeMessage]);

  async function verify(e: SyntheticEvent) {
    e.preventDefault();
    const digits = code.replace(/\s/g, "");
    if (!/^[0-9]{6}$/.test(digits)) {
      setCodeState("error");
      setCodeMessage(CODE_WORDS.malformed);
      return;
    }
    setCodeState("sending");
    try {
      api.resetScope();
      const answer = await api.request<unknown>("POST", "/v1/auth/sign-in-code/verify", {
        email,
        code: digits,
      });
      if (!isSignedIn(answer)) throw new Error("not a session");
      setCode("");
      setEmail("");
      onSignedIn?.(answer);
    } catch (err) {
      const words = codeWords(err);
      setCodeMessage(words);
      setCodeState(words === CODE_WORDS.off ? "off" : "error");
    }
  }

  async function submit(e: SyntheticEvent) {
    e.preventDefault();
    onAttempt?.();
    setState("sending");
    try {
      const turnstile_token = await humanCheck();
      await api.request("POST", "/v1/auth/magic-link", { email, turnstile_token });
      setState("sent");
    } catch (err) {
      setState("error");
      const code = err instanceof ApiProblem ? err.problem.code : "network";
      setMessage(
        err instanceof RequestTimeout
          ? // No answer in time: a slow server may have sent the e-mail (hard rule 5).
            "We could not confirm that the link was sent. Check your e-mail before asking for another one."
          : code === "rate_limited"
            ? "Too many attempts. Please wait a few minutes."
            : code === "validation_failed"
              ? "Please enter a valid e-mail address."
              : code === "turnstile_failed"
                ? // Only this failure: a retry of the same form cannot help, a new page can (C9 8028023784).
                  "The human check did not pass. Reload the page and try once more."
                : "Could not send the link. Please try again.",
      );
    }
  }

  if (state === "sent")
    return (
      <>
        <p role="status" ref={answer} tabIndex={-1}>
          Check your e-mail: if the address is valid, a sign-in link is on its way. It works once,
          for 15 minutes.
        </p>
        {codeEnabled && onSignedIn !== undefined && codeState !== "off" && (
          <form onSubmit={(e) => void verify(e)}>
            <label>
              Or type the six-digit code from the e-mail
              <input
                ref={codeField}
                className="sign-in-code"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={11}
                value={code}
                aria-invalid={codeState === "error"}
                onChange={(e) => {
                  setCode(e.target.value);
                }}
              />
            </label>
            <button type="submit" disabled={codeState === "sending"}>
              Sign in
            </button>
            {codeState === "error" && <p role="alert">{codeMessage}</p>}
          </form>
        )}
        {codeState === "off" && (
          <p role="status" ref={codeAnswer} tabIndex={-1}>
            {codeMessage}
          </p>
        )}
      </>
    );
  return (
    <form onSubmit={(e) => void submit(e)}>
      <label>
        E-mail
        <input
          type="email"
          required
          value={email}
          onChange={(e) => {
            setEmail(e.target.value);
          }}
        />
      </label>
      <div id="human-check" />
      <button type="submit" disabled={state === "sending"}>
        Send sign-in link
      </button>
      {state === "error" && (
        <p role="alert" ref={answer} tabIndex={-1}>
          {message}
        </p>
      )}
    </form>
  );
}
