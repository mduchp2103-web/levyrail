import { useEffect, useRef, useState } from "react";
import { ApiProblem, RequestTimeout, type ApiClient } from "./api.js";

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
 */
export function Callback({
  api,
  onSignedIn,
}: {
  api: ApiClient;
  onSignedIn: (s: SignedIn) => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const token = new URLSearchParams(window.location.hash.slice(1)).get("token");
    window.history.replaceState(null, "", window.location.pathname);
    if (token === null || token === "") {
      setError("This sign-in link is not valid. Please request a new one.");
      return;
    }
    api.resetScope();
    api
      .request<unknown>("POST", "/v1/auth/magic-link/verify", { token })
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
  }, [api, onSignedIn]);

  return error === null ? <p role="status">Signing you in…</p> : <p role="alert">{error}</p>;
}
