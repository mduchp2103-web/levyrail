/**
 * Sign-in with a provider (ADR-011 §2.1, §2.6; api-spec §6.2a). The page only starts the flow and
 * shows how it ended; nothing here knows who the person is.
 */

/** The providers the page has a button for, with the words on it (the API's list is open). */
export const LOGIN_PROVIDERS: Readonly<Record<string, string>> = {
  google: "Google",
  github: "GitHub",
};

/** The buttons for the providers the API lists, in the API's order; any other name is dropped. */
export function providerButtons(answer: unknown): { id: string; label: string }[] {
  const list = (answer as { providers?: unknown } | null)?.providers;
  if (!Array.isArray(list)) return [];
  return list.flatMap((p: unknown) =>
    typeof p === "string" && Object.hasOwn(LOGIN_PROVIDERS, p)
      ? [{ id: p, label: LOGIN_PROVIDERS[p] ?? p }]
      : [],
  );
}

/**
 * What a person reads for each code of `/sign-in?error=<code>` (ADR-011 §2.1, the closed list).
 * Never the provider's own text, and an unknown code never reaches the page.
 */
export const SIGN_IN_ERRORS: Readonly<Record<string, string>> = {
  oauth_denied:
    "You cancelled the sign-in at the provider. You can try again or use an e-mail link.",
  oauth_failed: "The sign-in with the provider did not finish. Please try again.",
  email_not_verified:
    "The provider has not verified your e-mail address, so we cannot sign you in with it. Verify it there, or use an e-mail link.",
  provider_unavailable: "That provider is not available right now. Use an e-mail link instead.",
  scope_refused:
    "We need to read your e-mail address from the provider, and that was not allowed. Try again and allow it, or use an e-mail link.",
  rate_limited: "Too many attempts. Please wait a few minutes.",
};

export const SIGN_IN_PATH = "/sign-in";

/**
 * The code of a failed provider sign-in, taken out of the address bar when the app starts, held in
 * memory and handed out again if asked again (the app is rendered twice in development). Only a
 * code of the closed list is kept; `forgetSignInError` drops it once a person is signed in.
 */
let held: string | null = null;
export function takeSignInError(): string | null {
  if (window.location.pathname === SIGN_IN_PATH && window.location.search !== "") {
    const code = new URLSearchParams(window.location.search).get("error");
    window.history.replaceState(null, "", window.location.pathname);
    if (code !== null && Object.hasOwn(SIGN_IN_ERRORS, code)) held = code;
  }
  return held;
}
export function forgetSignInError(): void {
  held = null;
}

/**
 * Starts the flow the way the API asks: a real form `POST` (so the browser follows the `303` to the
 * provider and keeps the binding cookie) with the human check's token and nothing else. Same
 * origin as the page: the cookie is `__Host-`.
 */
export function submitOAuthForm(provider: string, turnstileToken: string): void {
  const form = document.createElement("form");
  form.method = "POST";
  form.action = `/v1/auth/oauth/${encodeURIComponent(provider)}/start`;
  form.hidden = true;
  const field = document.createElement("input");
  field.type = "hidden";
  field.name = "turnstile_token";
  field.value = turnstileToken;
  form.append(field);
  document.body.append(form);
  form.submit();
}
