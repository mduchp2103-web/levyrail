import { useEffect, useRef, useState } from "react";
import { ApiProblem, type ApiClient, isDefiniteRefusal } from "./api.js";
import type { components, paths } from "./generated/openapi.js";

/** `POST /v1/notifications/email-checks/confirm` (docs/api-spec-v1.md §4.15). */
export type EmailCheckResult = components["schemas"]["EmailCheckResult"];
/** A path template that must exist in the OpenAPI document. */
const route = <P extends keyof paths>(path: P): P => path;

export interface EmailCheckApi {
  /** The token is single use: a call whose answer was lost is never repeated by the page. */
  confirmEmailCheck(token: string): Promise<EmailCheckResult>;
}

export function createEmailCheckApi(client: ApiClient): EmailCheckApi {
  return {
    confirmEmailCheck: (token) =>
      client.request("POST", route("/v1/notifications/email-checks/confirm"), { token }),
  };
}

type Phase =
  | { readonly kind: "reading" }
  | { readonly kind: "no-token" }
  | { readonly kind: "ready"; readonly token: string }
  | { readonly kind: "sending" }
  | { readonly kind: "verified" }
  | { readonly kind: "refused"; readonly message: string };

/**
 * `/settings/notifications/email#token=…` (F2 spec §4.15). The link of the e-mail opens this page
 * and **verifies nothing**: mail scanners and link previews open links on their own, so only the
 * button sends the token. The token is in the fragment, so it never reaches a server; the page
 * keeps it in memory and removes it from the address bar, so it is not in the history or on a
 * screen shared by accident. It is sent once, by the button, as the body of one POST; it is never
 * written to the page, to storage or to a log. The person who opens the link must be signed in
 * to the same workspace (the API takes the org and the user from the session, hard rule 2).
 */
export function EmailCheck({ api }: { api: EmailCheckApi }) {
  const [phase, setPhase] = useState<Phase>({ kind: "reading" });
  const read = useRef(false);

  useEffect(() => {
    if (read.current) return;
    read.current = true;
    const token = new URLSearchParams(window.location.hash.slice(1)).get("token");
    window.history.replaceState(null, "", window.location.pathname);
    setPhase(token === null || token === "" ? { kind: "no-token" } : { kind: "ready", token });
  }, []);

  async function confirm(token: string) {
    setPhase({ kind: "sending" });
    try {
      await api.confirmEmailCheck(token);
      setPhase({ kind: "verified" });
    } catch (err) {
      setPhase({
        kind: "refused",
        message:
          err instanceof ApiProblem && err.problem.status === 404
            ? "This link is not valid: it may have expired (it works for 24 hours), been used already, or belong to another workspace. Ask for a new one from the notification settings."
            : err instanceof ApiProblem && err.problem.status === 429
              ? "Too many attempts right now. Open the link from your e-mail again later."
              : isDefiniteRefusal(err)
                ? `The address was not confirmed (${err.problem.code}). Ask for a new link from the notification settings.`
                : "No clear answer arrived, so the address may or may not be confirmed. The link works once: check the notification settings, and ask for a new link if it is not confirmed.",
      });
    }
  }

  return (
    <section aria-labelledby="email-check-title">
      <h1 id="email-check-title">Confirm an address for alerts</h1>
      {phase.kind === "reading" && <p role="status">Reading the link…</p>}
      {phase.kind === "no-token" && (
        <p role="alert">
          This page opens from the link in the e-mail we sent. Open that link again, or ask for a
          new one from the notification settings.
        </p>
      )}
      {(phase.kind === "ready" || phase.kind === "sending") && (
        <>
          <p>
            Someone in your workspace asked to send Levyrail alerts to an address. If it was you or
            a colleague you know, confirm it below. If you did not expect this, close this page:
            nothing is sent to that address until it is confirmed.
          </p>
          <button
            type="button"
            disabled={phase.kind === "sending"}
            onClick={() => {
              if (phase.kind === "ready") void confirm(phase.token);
            }}
          >
            Confirm this address
          </button>
        </>
      )}
      {phase.kind === "verified" && (
        <p role="status">The address is confirmed. You can close this page.</p>
      )}
      {phase.kind === "refused" && <p role="alert">{phase.message}</p>}
    </section>
  );
}
