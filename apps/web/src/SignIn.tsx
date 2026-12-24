import { type SyntheticEvent, useEffect, useRef, useState } from "react";
import { ApiProblem, RequestTimeout, type ApiClient } from "./api.js";
import type { HumanCheck } from "./turnstile.js";

type State = "idle" | "sending" | "sent" | "error";

/**
 * Sign-in and sign-up are one form (ADR-005 §2.1). The answer never says whether the address has
 * an account: success always reads "check your e-mail".
 */
export function SignIn({
  api,
  humanCheck,
  onAttempt,
}: {
  api: ApiClient;
  humanCheck: HumanCheck;
  /** Called when the person asks for a link: whatever an earlier try said is no longer current. */
  onAttempt?: () => void;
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
      <p role="status" ref={answer} tabIndex={-1}>
        Check your e-mail: if the address is valid, a sign-in link is on its way. It works once, for
        15 minutes.
      </p>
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
