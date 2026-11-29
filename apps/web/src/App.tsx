import { useMemo, useState } from "react";
import { createApiClient } from "./api.js";
import { Callback, type SignedIn } from "./Callback.js";
import { SignIn } from "./SignIn.js";
import { turnstileCheck } from "./turnstile.js";

/** The routes of the scaffold. Onboarding, approvals and receipts arrive in the next PRs. */
export function App() {
  const api = useMemo(() => createApiClient(), []);
  const [session, setSession] = useState<SignedIn | null>(null);
  const path = window.location.pathname;
  if (session !== null)
    return (
      <main>
        <p>
          Signed in as {session.user.email} · {session.org.name}
        </p>
      </main>
    );
  if (path === "/auth/callback") return <Callback api={api} onSignedIn={setSession} />;
  const siteKey = String(import.meta.env.VITE_TURNSTILE_SITE_KEY ?? "");
  return (
    <SignIn
      api={api}
      humanCheck={turnstileCheck(() => document.getElementById("human-check"), siteKey)}
    />
  );
}
