import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActionDetail } from "./ActionDetail.js";
import { ActionQueue } from "./ActionQueue.js";
import { ApiProblem, createApiClient, type ApiClient } from "./api.js";
import { Callback, isSignedIn, type SignedIn } from "./Callback.js";
import { ApiKeys } from "./ApiKeys.js";
import { Onboarding } from "./Onboarding.js";
import { createAccountApi, type AccountApi } from "./planned-account.js";
import { createLevyrailApi, type LevyrailApi } from "./levyrail-api.js";
import { ReceiptPage } from "./Receipt.js";
import { createPlannedApi, type PlannedApi } from "./planned.js";
import { Link, navigate, usePath } from "./router.js";
import { SignIn } from "./SignIn.js";
import { UsageAndSwitch } from "./UsageAndSwitch.js";
import { turnstileCheck, type HumanCheck } from "./turnstile.js";

const CHANNEL = "levyrail-session";

type State =
  | { readonly kind: "loading" }
  | { readonly kind: "unreachable" }
  | { readonly kind: "signed-out" }
  | { readonly kind: "locked" }
  | { readonly kind: "signed-in"; readonly session: SignedIn };

/** Every request goes through this: a 401 means the session ended (expired, revoked, signed out). */
function endingSessionOn401(client: ApiClient, onEnded: () => void): ApiClient {
  return {
    resetScope: () => {
      client.resetScope();
    },
    request: async <T,>(method: string, path: string, body?: unknown): Promise<T> => {
      try {
        return await client.request<T>(method, path, body);
      } catch (err) {
        if (err instanceof ApiProblem && err.problem.status === 401) onEnded();
        throw err;
      }
    },
  };
}

export interface AppProps {
  /** Tests pass their own; the browser uses same-origin fetch and the CSRF cookie. */
  readonly client?: ApiClient;
  readonly humanCheck?: HumanCheck;
}

/**
 * Session and routes. Who is signed in is asked of the API on every load (`GET /v1/session`,
 * ADR-005 §2.3): the browser keeps no session of its own. On sign-in, sign-out or a session that
 * ended, the client scope is reset so an answer issued under the previous tenant is discarded,
 * and the signed-in screens are remounted so nothing of that tenant stays on the page (ADR-002).
 * Tabs share the session cookie: a sign-in or sign-out in another tab is announced on a
 * BroadcastChannel and the session is asked again, also whenever the tab gets the focus back.
 */
export function App({ client, humanCheck }: AppProps) {
  const base = useMemo(() => client ?? createApiClient(), [client]);
  const [state, setState] = useState<State>({ kind: "loading" });
  const [signOutFailed, setSignOutFailed] = useState(false);
  const path = usePath();

  const stateNow = useRef(state);
  stateNow.current = state;
  // One channel per tab: a channel does not hear its own messages, the other tabs do.
  const channel = useRef<BroadcastChannel | null>(null);
  const announce = useCallback(() => {
    channel.current?.postMessage("changed"); // no data: every tab asks the API itself
  }, []);

  const end = useCallback(() => {
    base.resetScope();
    setState({ kind: "signed-out" });
  }, [base]);
  const api = useMemo(() => endingSessionOn401(base, end), [base, end]);
  const planned = useMemo(() => createPlannedApi(api), [api]);
  const screens = useMemo(
    () => ({ ...createLevyrailApi(api), ...planned, ...createAccountApi(api) }),
    [api, planned],
  );

  /** Ask the API who is signed in. `quiet` keeps the current screen while the answer is awaited. */
  const load = useCallback(
    (quiet = false) => {
      if (!quiet) setState({ kind: "loading" });
      planned.getSession().then(
        (session) => {
          if (!isSignedIn(session)) {
            if (!quiet) setState({ kind: "unreachable" });
            return;
          }
          if ((session as { locked?: unknown }).locked === true) {
            base.resetScope();
            setState({ kind: "locked" });
            return;
          }
          const now = stateNow.current;
          const same =
            now.kind === "signed-in" &&
            now.session.org.id === session.org.id &&
            now.session.user.id === session.user.id;
          if (same) return;
          // Another user or org than the page was showing: nothing of the previous one may stay.
          base.resetScope();
          setState({ kind: "signed-in", session });
        },
        (err: unknown) => {
          // A 401 already ended the session above; an answer from a previous scope is not ours.
          if (!(err instanceof ApiProblem)) {
            if (!quiet) setState((s) => (s.kind === "loading" ? { kind: "unreachable" } : s));
          } else if (err.problem.code === "account_locked") {
            base.resetScope();
            setState({ kind: "locked" });
          } else if (err.problem.status !== 401 && !quiet) setState({ kind: "unreachable" });
        },
      );
    },
    [base, planned],
  );

  // The callback page signs in by itself; asking first would only answer 401.
  const signingIn = () =>
    window.location.pathname === "/auth/callback" && window.location.hash.includes("token=");
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    if (signingIn()) setState({ kind: "signed-out" });
    else load();
  }, [load]);

  useEffect(() => {
    const recheck = () => {
      const kind = stateNow.current.kind;
      if (document.visibilityState === "hidden" || kind === "loading" || signingIn()) return;
      load(kind === "signed-in");
    };
    try {
      channel.current = new BroadcastChannel(CHANNEL);
      channel.current.addEventListener("message", recheck);
    } catch {
      // No BroadcastChannel: the tab still asks again when it gets the focus back.
    }
    window.addEventListener("focus", recheck);
    document.addEventListener("visibilitychange", recheck);
    return () => {
      channel.current?.close();
      channel.current = null;
      window.removeEventListener("focus", recheck);
      document.removeEventListener("visibilitychange", recheck);
    };
  }, [load]);

  const signedIn = useCallback(
    (session: SignedIn) => {
      base.resetScope();
      setSignOutFailed(false);
      setState({ kind: "signed-in", session });
      navigate("/", { replace: true }); // Back must not return to the used sign-in link
      announce();
    },
    [announce, base],
  );

  async function signOut() {
    setSignOutFailed(false);
    try {
      await planned.deleteSession();
    } catch (err) {
      if (!(err instanceof ApiProblem && err.problem.status === 401)) {
        // Not confirmed by the server: the session may still be live, so do not pretend.
        setSignOutFailed(true);
        return;
      }
    }
    end();
    navigate("/", { replace: true });
    announce();
  }

  if (state.kind === "loading") return <p role="status">Loading…</p>;
  if (state.kind === "unreachable")
    return (
      <main>
        <p role="alert">Could not reach Levyrail.</p>
        <button
          type="button"
          onClick={() => {
            load();
          }}
        >
          Try again
        </button>
      </main>
    );
  if (state.kind === "locked")
    return (
      <main>
        <p role="alert">This account is locked. Contact support.</p>
      </main>
    );
  if (state.kind === "signed-out") {
    if (path === "/auth/callback") return <Callback api={api} onSignedIn={signedIn} />;
    const siteKey = String(import.meta.env.VITE_TURNSTILE_SITE_KEY ?? "");
    return (
      <SignIn
        api={api}
        humanCheck={
          humanCheck ?? turnstileCheck(() => document.getElementById("human-check"), siteKey)
        }
      />
    );
  }
  const { session } = state;
  return (
    <>
      <header>
        <Link to="/">Levyrail</Link>
        <nav>
          <Link to="/start">Get started</Link> <Link to="/">Approvals</Link>{" "}
          <Link to="/keys">API keys</Link> <Link to="/usage">Usage and kill switch</Link>
        </nav>
        <span>
          Signed in as {session.user.email} · {session.org.name}
        </span>
        <button type="button" onClick={() => void signOut()}>
          Sign out
        </button>
        {signOutFailed && <p role="alert">Could not sign out. You are still signed in.</p>}
      </header>
      {/* Keyed by org and user: a change of tenant remounts every signed-in screen. */}
      <main key={`${session.org.id}:${session.user.id}`}>{route(path, screens, session)}</main>
    </>
  );
}

/** More screens arrive in the next PRs (onboarding, keys, usage). */
function route(
  path: string,
  api: LevyrailApi & PlannedApi & AccountApi,
  session: SignedIn,
): ReactNode {
  if (path === "/start")
    return <Onboarding api={api} userId={session.user.id} workspace={session.org.name} />;
  if (path === "/") return <ActionQueue api={api} />;
  if (path === "/keys") return <ApiKeys api={api} />;
  if (path === "/usage") return <UsageAndSwitch api={api} />;
  const [, id, receipt] = /^\/actions\/([^/]+)(\/receipt)?$/.exec(path) ?? [];
  if (id !== undefined) {
    try {
      const actionId = decodeURIComponent(id);
      if (receipt !== undefined) return <ReceiptPage key={actionId} api={api} id={actionId} />;
      return <ActionDetail key={actionId} api={api} id={actionId} />;
    } catch {
      // A malformed escape is not an action id: fall through to "not found".
    }
  }
  return (
    <p>
      Page not found. <Link to="/">Back to approvals</Link>
    </p>
  );
}
