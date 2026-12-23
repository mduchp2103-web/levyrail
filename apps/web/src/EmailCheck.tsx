import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ApiProblem, type ApiClient, isDefiniteRefusal } from "./api.js";
import type { components, paths } from "./generated/openapi.js";
import { Loading } from "./PageState.js";
import { refocus } from "./focus.js";
import { isPathOf } from "./routes.js";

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

/** The dashboard path the link of the e-mail opens (the API's `EMAIL_CHECK_PAGE`). */
export const EMAIL_CHECK_PATH = "/settings/approval-channels/email";

/**
 * The token of the link, held in memory only. It is taken out of the fragment at once, when the
 * app starts and before any screen (the sign-in form loads a third-party script that can read the
 * address), so the address bar, the history and the page never show it; a person who is signed out
 * signs in (in another tab) and the page comes back with the token still here. Asking again
 * returns the same token until `forgetEmailCheckToken`; a later link replaces it.
 */
let held: string | null = null;
export function takeEmailCheckToken(): string | null {
  if (isPathOf(window.location.pathname, EMAIL_CHECK_PATH) && window.location.hash !== "") {
    const token = new URLSearchParams(window.location.hash.slice(1)).get("token");
    window.history.replaceState(null, "", window.location.pathname);
    if (token !== null && token !== "") held = token;
  }
  return held;
}
/** The token is spent or abandoned: nothing of it stays in memory. */
export function forgetEmailCheckToken(): void {
  held = null;
}

const UNKNOWN_OUTCOME =
  "No clear answer arrived, so the address may or may not be confirmed. The link works once: open it again to see; if it is no longer valid, ask the person who added the address to send a new link.";

type Phase =
  | { readonly kind: "reading" }
  | { readonly kind: "no-token" }
  | { readonly kind: "ready"; readonly token: string }
  | { readonly kind: "sending" }
  | { readonly kind: "verified" }
  | { readonly kind: "refused"; readonly message: string };

/**
 * `/settings/approval-channels/email#token=…`, once `/settings/notifications/email` (F2 spec §4.15). The link of the e-mail opens this page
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
    const token = takeEmailCheckToken();
    setPhase(token === null ? { kind: "no-token" } : { kind: "ready", token });
  }, []);

  // The answer takes the focus when the button goes, so a screen reader reads it. A layout
  // effect: the focus moves in the same commit that shows the answer, never a moment later.
  const answer = useRef<HTMLParagraphElement>(null);
  useLayoutEffect(() => {
    if (phase.kind === "verified" || phase.kind === "refused") refocus(answer.current);
  }, [phase.kind]);

  async function confirm(token: string) {
    setPhase({ kind: "sending" });
    // Sent once: whatever the answer, the page does not keep the token or send it again. A person
    // who needs to try again opens the link of the e-mail again.
    forgetEmailCheckToken();
    try {
      const result = await api.confirmEmailCheck(token);
      // Anything but the documented answer is not shown as a success.
      if ((result as { state?: unknown }).state === "verified") setPhase({ kind: "verified" });
      else setPhase({ kind: "refused", message: UNKNOWN_OUTCOME });
    } catch (err) {
      const status = err instanceof ApiProblem ? err.problem.status : 0;
      setPhase({
        kind: "refused",
        message:
          status === 404
            ? "This link is not valid here: it may have expired (it works for 24 hours), been used already, or belong to another workspace. If you belong to several workspaces, sign in to the one that asked for this address and open the link from the e-mail again. Otherwise ask the person who added the address to send a new link."
            : status === 401 || status === 403 || status === 409
              ? "You are not signed in to the workspace that asked for this address. Sign in to the workspace that asked, then open the link from the e-mail again: the link has not been used."
              : status === 429
                ? "Too many attempts right now. Open the link from your e-mail again later."
                : isDefiniteRefusal(err)
                  ? `The address was not confirmed (${err.problem.code}). Open the link from the e-mail again; if it still fails, ask the person who added the address to send a new link.`
                  : UNKNOWN_OUTCOME,
      });
    }
  }

  return (
    <section aria-labelledby="email-check-title">
      <h1 id="email-check-title">Confirm an address for alerts</h1>
      {phase.kind === "reading" && <Loading>Reading the link…</Loading>}
      {phase.kind === "no-token" && (
        <p role="alert">
          This page opens from the link in the e-mail we sent. Open that link again, or ask the
          person who added the address to send a new one.
        </p>
      )}
      {phase.kind === "sending" && <p role="status">Confirming…</p>}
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
        <p role="status" ref={answer} tabIndex={-1}>
          The address is confirmed. You can close this page.
        </p>
      )}
      {phase.kind === "refused" && (
        <p role="alert" ref={answer} tabIndex={-1}>
          {phase.message}
        </p>
      )}
    </section>
  );
}
