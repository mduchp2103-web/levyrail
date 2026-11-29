import { useEffect, useRef, useState } from "react";
import { ApiProblem, type ApiClient } from "./api.js";

export interface SignedIn {
  readonly user: { readonly id: string; readonly display_name: string; readonly email: string };
  readonly org: { readonly id: string; readonly name: string };
  readonly expires_at: string;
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
      .request<SignedIn>("POST", "/v1/auth/magic-link/verify", { token })
      .then(onSignedIn)
      .catch((err: unknown) => {
        const code = err instanceof ApiProblem ? err.problem.code : "network";
        setError(
          code === "account_locked"
            ? "This account is locked. Contact support."
            : "This sign-in link is invalid, expired or already used. Please request a new one.",
        );
      });
  }, [api, onSignedIn]);

  return error === null ? <p role="status">Signing you in…</p> : <p role="alert">{error}</p>;
}
