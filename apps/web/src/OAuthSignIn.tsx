import { useEffect, useState } from "react";
import type { ApiClient } from "./api.js";
import {
  SIGN_IN_ERRORS,
  forgetSignInError,
  providerButtons,
  submitOAuthForm,
} from "./oauth-login.js";
import type { HumanCheck } from "./turnstile.js";

/**
 * Under the e-mail form: one button for each provider the API has switched on (ADR-011 §2.6), and
 * the sentence for a provider sign-in that failed (`oauthError`, the code of `/sign-in?error=…`).
 * The buttons are an addition: a page that cannot ask the API shows the e-mail form alone.
 */
export function OAuthSignIn({
  api,
  humanCheck,
  oauthError = null,
  startOAuth = submitOAuthForm,
}: {
  api: ApiClient;
  humanCheck: HumanCheck;
  oauthError?: string | null;
  /** Hands the browser to the API's start route; replaced in tests. */
  startOAuth?: (provider: string, turnstileToken: string) => void;
}) {
  const [providers, setProviders] = useState<{ id: string; label: string }[]>([]);
  // What a click that went wrong says; a click also drops the sentence of an earlier failure.
  const [startError, setStartError] = useState<string | null>(null);
  const [passed, setPassed] = useState(false);
  const message =
    startError ?? (passed || oauthError === null ? null : (SIGN_IN_ERRORS[oauthError] ?? null));
  const [sending, setSending] = useState(false);

  useEffect(() => {
    let current = true;
    api
      .request<unknown>("GET", "/v1/auth/providers")
      .then((answer) => {
        if (current) setProviders(providerButtons(answer));
      })
      .catch(() => undefined);
    return () => {
      current = false;
    };
  }, [api]);

  async function viaProvider(provider: string) {
    setSending(true);
    setStartError(null);
    setPassed(true);
    forgetSignInError();
    try {
      // The widget goes into the same box as the e-mail form's: one check at a time.
      const token = await humanCheck("oauth_start");
      startOAuth(provider, token);
    } catch {
      setStartError("Could not start the sign-in. Please try again.");
    }
    setSending(false);
  }

  return (
    <>
      <div id="human-check-oauth" />
      {message !== null && <p role="alert">{message}</p>}
      {providers.length > 0 && (
        <div>
          <p>Or continue with</p>
          {providers.map((p) => (
            <button
              key={p.id}
              type="button"
              disabled={sending}
              onClick={() => void viaProvider(p.id)}
            >
              Continue with {p.label}
            </button>
          ))}
        </div>
      )}
    </>
  );
}
