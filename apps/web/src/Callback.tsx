import { useCallback, useEffect, useRef, useState } from "react";
import { ApiProblem, RequestTimeout, type ApiClient } from "./api.js";
import { Button } from "./ui/Button.js";

export interface SignedIn {
  readonly user: {
    readonly id: string;
    readonly display_name: string | null;
    readonly email: string;
  };
  readonly org: { readonly id: string; readonly name: string };
  readonly expires_at: string;
}

const text = (o: unknown, key: string): boolean =>
  typeof o === "object" && o !== null && typeof (o as Record<string, unknown>)[key] === "string";

/** A text, or null: the display name of a user who has none (spec §6.2, #441). */
const textOrNull = (o: unknown, key: string): boolean =>
  typeof o === "object" &&
  o !== null &&
  ["string", "object"].includes(typeof (o as Record<string, unknown>)[key]) &&
  ((o as Record<string, unknown>)[key] === null ||
    typeof (o as Record<string, unknown>)[key] === "string");

/** The session shape of sign-in and of `GET /v1/session` (which adds `locked`). */
export function isSignedIn(a: unknown): a is SignedIn {
  if (typeof a !== "object" || a === null) return false;
  const { user, org } = a as { user?: unknown; org?: unknown };
  return (
    text(user, "id") &&
    textOrNull(user, "display_name") &&
    text(user, "email") &&
    text(org, "id") &&
    text(org, "name") &&
    text(a, "expires_at")
  );
}

/**
 * `/auth/callback#token=…` (ADR-005 §2.1). The token is in the fragment, so it never reaches a
 * server; the page removes it from the address bar before posting it, and posts it once.
 *
 * F13-28: a link would replace a live session with the account it was sent for, so a link sent by
 * someone else could sign the opener into their account. When a session may be live (its cookie is
 * there), the page asks the session first; if one answers, it names that address and posts the
 * token only after a press. "Stay signed in" keeps the session and never posts the token.
 */
export function Callback({
  api,
  onSignedIn,
  // The App passes its own check, where an unknown answer counts as "may be live".
  sessionMayBeLive = () => api.hasSessionCookie?.() === true,
  checkSession = () => api.request<unknown>("GET", "/v1/session"),
  onStay = () => {
    window.location.assign("/");
  },
  onHolding = () => undefined,
}: {
  api: ApiClient;
  onSignedIn: (s: SignedIn) => void;
  /** Whether a session cookie is there (the CSRF cookie that comes with it). */
  sessionMayBeLive?: () => boolean;
  /**
   * The session check. The App gives its raw client, so that the session guard's own answers to a
   * 401 or a locked account do not take this page away while it asks.
   */
  checkSession?: () => Promise<unknown>;
  onStay?: () => void;
  /** True while this page holds a link, so the App does not reload the session under it. */
  onHolding?: (holding: boolean) => void;
}) {
  const [error, setError] = useState<string | null>(null);
  // The signed-in address, or "" when a session may be live but the check could not say whose.
  const [asking, setAsking] = useState<string | null>(null);
  const started = useRef(false);
  const token = useRef<string | null>(null);
  const pressed = useRef(false);

  const verify = useCallback(() => {
    const t = token.current;
    if (t === null) return;
    token.current = null; // posted once
    setAsking(null);
    api.resetScope();
    api
      .request<unknown>("POST", "/v1/auth/magic-link/verify", { token: t })
      .finally(() => {
        onHolding(false);
      })
      .then((answer) => {
        // The client does not check shapes; only a real session may reach the signed-in state.
        if (isSignedIn(answer)) onSignedIn(answer);
        else setError("Sign-in failed. Please request a new link.");
      })
      .catch((err: unknown) => {
        if (err instanceof RequestTimeout) {
          // No answer in time: the server may have used the token and set the session already, so
          // the link is neither called invalid nor used, and nobody is told they are signed out.
          setError(
            "We could not confirm that you are signed in. Open Levyrail again: if you are signed in you will see your workspace, otherwise request a new link.",
          );
          return;
        }
        if (!(err instanceof ApiProblem)) {
          // The request failed before any answer (no network): the page cannot tell more.
          setError(
            "Could not reach Levyrail. Open the link from your e-mail again, or request a new one.",
          );
          return;
        }
        // Only the API's own word makes the link invalid or used. A 429 did not use the token,
        // and a 5xx or a proxy's page says nothing about it, so neither blames the link.
        const { code, status } = err.problem;
        setError(
          code === "account_locked"
            ? "This account is locked. Contact support."
            : code === "invalid_token" || code === "validation_failed"
              ? "This sign-in link is invalid, expired or already used. Please request a new one."
              : status === 429
                ? "Too many sign-in attempts right now. Open the link again later: it has not been used."
                : "Could not finish signing you in. Open the link from your e-mail again, or request a new one.",
        );
      });
  }, [api, onSignedIn, onHolding]);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const t = new URLSearchParams(window.location.hash.slice(1)).get("token");
    window.history.replaceState(null, "", window.location.pathname);
    if (t === null || t === "") {
      setError("This sign-in link is not valid. Please request a new one.");
      return;
    }
    token.current = t;
    onHolding(true);
    if (!sessionMayBeLive()) {
      verify();
      return;
    }
    // Only a 401 says there is no session to replace. Any other answer or failure, with the cookie
    // there, asks too, without an address (C14 on F13-28).
    checkSession().then(
      (s) => {
        setAsking(isSignedIn(s) ? s.user.email : "");
      },
      (err: unknown) => {
        if (err instanceof ApiProblem && err.problem.status === 401) verify();
        else setAsking("");
      },
    );
  }, [verify, sessionMayBeLive, checkSession, onHolding]);

  // After "Sign in with the link" the pressed button is gone: the focus moves to what replaced it,
  // not to the page's body (review of #2755, nit 6). One function for the page's life, so a later
  // render does not focus the line again (C7, #2770 N2).
  const takeFocus = useCallback((p: HTMLParagraphElement | null) => {
    if (p !== null && pressed.current) p.focus();
  }, []);

  const stay = () => {
    token.current = null; // never posted
    setAsking(null);
    onHolding(false);
    onStay();
  };

  if (asking !== null)
    return (
      <div
        role="alertdialog"
        // The first sentence names the dialog; the rest describes it (review of #2755, nit 6).
        aria-labelledby="callback-ask"
        aria-describedby="callback-ask-more"
        className="callback-ask"
        onKeyDown={(e) => {
          if (e.key !== "Escape") return;
          e.preventDefault();
          stay();
        }}
      >
        <p>
          <span id="callback-ask">
            {asking === "" ? (
              <>You may already be signed in on this browser.</>
            ) : (
              <>
                You are signed in as <strong>{asking}</strong>.
              </>
            )}
          </span>{" "}
          <span id="callback-ask-more">
            This link signs this browser into the account it was sent to instead. Only go on if you
            asked for this link yourself.
          </span>
        </p>
        <p>
          <Button
            autoFocus // the safe default takes the focus
            variant="primary"
            onClick={stay}
          >
            Stay signed in
          </Button>{" "}
          <Button
            onClick={() => {
              pressed.current = true;
              verify();
            }}
          >
            Sign in with the link
          </Button>
        </p>
      </div>
    );
  if (error !== null)
    return (
      // Its own key: an error is a new alert, not the status line with its role changed in place,
      // which some screen readers do not announce (C7, #2770 N1).
      <p key="error" role="alert" tabIndex={-1} ref={takeFocus}>
        {error}
      </p>
    );
  return (
    <p key="status" role="status" tabIndex={-1} ref={takeFocus}>
      Signing you in…
    </p>
  );
}
