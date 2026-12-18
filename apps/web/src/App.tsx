import {
  lazy,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ActionDetail } from "./ActionDetail.js";
import { ActionQueue } from "./ActionQueue.js";
import { type AnomalyApi, createAnomalyApi } from "./anomaly.js";
import { ApiProblem, createApiClient, type ApiClient } from "./api.js";
import { Callback, isSignedIn, type SignedIn } from "./Callback.js";
import { ClientPicker } from "./ClientPicker.js";
import { createClientsApi } from "./clients.js";
import { createSessionGuard, type Outcome } from "./session-guard.js";
import { ApiKeys } from "./ApiKeys.js";
import {
  EMAIL_CHECK_PATH,
  EmailCheck,
  createEmailCheckApi,
  takeEmailCheckToken,
  type EmailCheckApi,
} from "./EmailCheck.js";
import { Install } from "./Install.js";
import { NOTIFICATIONS_PATH, NotificationSettings } from "./NotificationSettings.js";
import {
  createChatApi,
  createNotificationsApi,
  type ChatApi,
  type NotificationsApi,
} from "./notifications.js";
import { mcpEndpoint } from "./install-prompt.js";
import { useMobileMenu } from "./mobile-menu.js";
import { Onboarding } from "./Onboarding.js";
import { createAccountApi, type AccountApi } from "./planned-account.js";
import { createLevyrailApi, type LevyrailApi } from "./levyrail-api.js";
import { ReceiptPage } from "./Receipt.js";
import { receiptSignatureCheck } from "./receipt-check.js";
import { CLIENT_REPORT_PATH, ClientReport } from "./ClientReport.js";
import { REPORT_PATH, Report } from "./Report.js";
import { createReportExportApi, type ReportExportApi, sessionRole } from "./report-export.js";
import { createReportApi, type ReportApi } from "./report.js";
import { type BrandingApi, createBrandingApi } from "./branding.js";
import { WALLETS_PATH, WalletLimits } from "./WalletLimits.js";
import { createWalletsApi, type WalletsApi } from "./wallets.js";
import { createPlannedApi, type PlannedApi } from "./planned.js";
import { PolicyScreen } from "./PolicyScreen.js";
import { createOnboardingApi } from "./onboarding.js";
import {
  createPolicyApi,
  createPolicySaveApi,
  type PolicyApi,
  type PolicyPublishApi,
} from "./policy.js";
import type { PolicySaveApi } from "./policy-save.js";
import { TEMPLATES_PATH, templatesOn } from "./policy-templates.js";
import { PolicyPreview, PREVIEW_PATH } from "./PolicyPreview.js";
import { createPolicyPreviewApi, type PolicyPreviewApi } from "./policy-preview.js";
import { createPublicationApi, type PublicationApi } from "./publication.js";
import { SIGNED_OUT_TITLE, titleOf } from "./page-title.js";
import { Link, navigate, usePath } from "./router.js";
import { AuthFrame, Logo } from "./AuthFrame.js";
import { OAuthSignIn, prefetchProviders } from "./OAuthSignIn.js";
import { SignIn } from "./SignIn.js";
import { forgetSignInError, takeSignInError } from "./oauth-login.js";
import { Budget } from "./Budget.js";
import { createBudgetApi, type BudgetApi } from "./budget.js";
import { createResolutionApi, type ResolutionApi } from "./resolution.js";
import { UsageAndSwitch } from "./UsageAndSwitch.js";
import { turnstileCheck, type HumanCheck } from "./turnstile.js";
import { Loading } from "./PageState.js";

import { Members } from "./Members.js";
import { createMembersApi, type MembersApi, MEMBERS_PATH, membersOn } from "./members.js";
import { WebhookEndpoints } from "./WebhookEndpoints.js";
import {
  createWebhookDeliveriesApi,
  createWebhooksApi,
  type WebhookDeliveriesApi,
  type WebhooksApi,
  WEBHOOKS_PATH,
  webhooksOn,
} from "./webhooks.js";
import { VerifiedRate } from "./VerifiedRate.js";
import {
  createVerifiedRateApi,
  type VerifiedRateApi,
  VERIFIED_RATE_PAGE,
  verifiedRateOn,
} from "./verified-rate.js";

/** Only this page carries the contract package (its catalog and `describePolicy`). */
const PolicyTemplatesPage = lazy(() => import("./PolicyTemplatesPage.js"));

const CHANNEL = "levyrail-session";

type State =
  | { readonly kind: "loading" }
  | { readonly kind: "unreachable" }
  | { readonly kind: "signed-out" }
  | { readonly kind: "locked" }
  | { readonly kind: "signed-in"; readonly session: SignedIn };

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
  // The token of an e-mail link leaves the address bar before any screen can read it (a no-op on
  // every other path, and the same token if asked again).
  takeEmailCheckToken();
  // The same for the code of a failed provider sign-in (`/sign-in?error=…`).
  const oauthError = takeSignInError();
  const base = useMemo(() => client ?? createApiClient(), [client]);
  const [state, setState] = useState<State>({ kind: "loading" });
  const [signOutFailed, setSignOutFailed] = useState(false);
  // A new try of any kind makes the sentence of a failed provider sign-in out of date.
  const [oauthErrorPassed, setOauthErrorPassed] = useState(false);
  const path = usePath();

  // WCAG 2.4.3: after a move to another page (not the first load), the focus starts at the new
  // content instead of staying on the link that was pressed. A screen that put the focus inside
  // its content itself (its effects run first) keeps it.
  const main = useRef<HTMLElement>(null);
  const shownPath = useRef(path);
  useEffect(() => {
    if (shownPath.current === path) return;
    shownPath.current = path;
    if (main.current === null || main.current.contains(document.activeElement)) return;
    main.current.focus();
  }, [path]);

  // WCAG 2.4.2: the tab names the page shown. The client version keeps the title it sets itself
  // (this effect runs after the screen's own, so it must not overwrite it).
  useEffect(() => {
    if (state.kind === "signed-in" && path !== CLIENT_REPORT_PATH) document.title = titleOf(path);
    else if (state.kind === "signed-out") document.title = SIGNED_OUT_TITLE;
    else if (path !== CLIENT_REPORT_PATH) document.title = "Levyrail";
  }, [state.kind, path]);

  // After a client switch the picker that had the focus is gone (the page is remounted for the
  // new client, maybe on the same path): the focus starts at the new content (WCAG 2.4.3).
  // `focusAfterSwitch` holds the org the page showed when the switch was asked for: the focus
  // moves only if the page now shows another one (after a switch whose answer was lost, the app
  // asks which client the session is in, and it may be the same). If it stays set (no switch
  // happened), the next change to another org focuses main: that page is new anyway.
  const focusAfterSwitch = useRef<string | null>(null);
  useEffect(() => {
    if (focusAfterSwitch.current === null || state.kind !== "signed-in") return;
    const before = focusAfterSwitch.current;
    focusAfterSwitch.current = null;
    if (state.session.org.id !== before) main.current?.focus();
  }, [state]);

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
  const lock = useCallback(() => {
    base.resetScope();
    setState({ kind: "locked" });
  }, [base]);
  const loadLatest = useRef<(quiet?: boolean) => void>(() => undefined);
  const guard = useMemo(
    () =>
      createSessionGuard(base, {
        ended: end,
        locked: lock,
        check: () => {
          loadLatest.current(true);
        },
      }),
    [base, end, lock],
  );
  const api = guard.client;
  const planned = useMemo(() => createPlannedApi(api), [api]);
  const screens = useMemo(
    () => ({
      ...createLevyrailApi(api),
      ...planned,
      ...createAccountApi(api),
      ...createBudgetApi(api),
      ...createResolutionApi(api),
      ...createPolicyApi(api),
      ...createPolicySaveApi(api),
      ...createPolicyPreviewApi(api),
      ...createPublicationApi(api),
      ...createEmailCheckApi(api),
      ...createNotificationsApi(api),
      ...createChatApi(api),
      ...createReportApi(api),
      ...createBrandingApi(api),
      ...createWalletsApi(api),
      ...createAnomalyApi(api),
      ...createClientsApi(api),
      ...createOnboardingApi(api),
      ...createMembersApi(api),
      ...createWebhooksApi(api),
      ...createWebhookDeliveriesApi(api),
      ...createVerifiedRateApi(api),
      ...createReportExportApi(api),
    }),
    [api, planned],
  );

  /**
   * Ask the API who is signed in. `quiet` keeps the current screen while the answer is awaited;
   * the guard holds every other request and answer until then, so nothing of another session
   * can appear under this one's name.
   */
  const load = useCallback(
    (quiet = false) => {
      if (!quiet) setState({ kind: "loading" });
      const found = guard.begin();
      // Whatever happens below, the check ends, and it ends as "changed" unless the answer
      // names the very user and org the page is showing.
      let outcome: Outcome = "changed";
      planned
        .getSession()
        .then(
          (session) => {
            if (!isSignedIn(session)) {
              // Not an answer about the session: nothing is known, so nothing goes through.
              guard.distrust();
              if (!quiet) setState({ kind: "unreachable" });
              return;
            }
            if ((session as { locked?: unknown }).locked === true) {
              base.resetScope();
              setState({ kind: "locked" });
              return;
            }
            const now = stateNow.current;
            if (
              now.kind === "signed-in" &&
              now.session.org.id === session.org.id &&
              now.session.user.id === session.user.id
            ) {
              outcome = "same";
              return;
            }
            // Another user or org than the page was showing: nothing of the previous one may stay.
            base.resetScope();
            setState({ kind: "signed-in", session });
          },
          (err: unknown) => {
            // A 401 already ended the session in the guard.
            if (!(err instanceof ApiProblem)) {
              // No answer: the session is not confirmed, so the next request asks again first.
              guard.distrust();
              if (!quiet) setState((s) => (s.kind === "loading" ? { kind: "unreachable" } : s));
            } else if (err.problem.code === "account_locked") {
              base.resetScope();
              setState({ kind: "locked" });
            } else if (err.problem.status !== 401) {
              guard.distrust();
              if (!quiet) setState({ kind: "unreachable" });
            }
          },
        )
        .finally(() => {
          found(outcome);
        });
    },
    [base, guard, planned],
  );
  loadLatest.current = load;

  // The callback page signs in by itself; asking first would only answer 401.
  const signingIn = () =>
    window.location.pathname === "/auth/callback" && window.location.hash.includes("token=");
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    if (signingIn()) setState({ kind: "signed-out" });
    else {
      // No session cookie: most likely signed out, so the sign-in buttons will be needed. Their
      // list is asked for alongside the session check rather than after it.
      if (base.hasSessionCookie?.() === false) prefetchProviders(api);
      load();
    }
  }, [load, api, base]);

  useEffect(() => {
    const recheck = () => {
      const kind = stateNow.current.kind;
      // Not the moment to ask (the first answer is on its way, this tab is signing in itself,
      // or it is not shown): remembered, so the next request asks the session first.
      if (kind === "loading" || signingIn() || document.visibilityState === "hidden") {
        guard.distrust();
        return;
      }
      load(kind === "signed-in");
    };
    const heard = (message: MessageEvent<unknown>) => {
      // "changing": another tab is about to sign in; the cookie may change at any moment.
      if (message.data === "changing") guard.distrust();
      else recheck();
    };
    try {
      channel.current = new BroadcastChannel(CHANNEL);
      channel.current.addEventListener("message", heard);
      if (signingIn()) channel.current.postMessage("changing");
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
  }, [guard, load]);

  const signedIn = useCallback(
    (session: SignedIn) => {
      base.resetScope();
      forgetSignInError();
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
        // Not confirmed by the server: the session may still be live, so do not pretend. On a
        // phone the drawer closes, so the alert in the header is not under it.
        setSignOutFailed(true);
        if (menu.open) menu.dismiss();
        return;
      }
    }
    end();
    navigate("/", { replace: true });
    announce();
  }

  const menu = useMobileMenu(path);
  // The page itself does not depend on the ☰ menu: kept as the same element while the menu opens
  // and closes, React leaves the page as it is instead of rendering it again.
  const page = useMemo(
    () =>
      state.kind === "signed-in" && path !== CLIENT_REPORT_PATH
        ? route(path, screens, state.session)
        : null,
    [path, screens, state],
  );

  // Every page outside the signed-in screens still has one landmark and one heading (axe).
  if (state.kind === "loading")
    return (
      <AuthFrame title="Levyrail">
        <Loading />
      </AuthFrame>
    );
  if (state.kind === "unreachable")
    return (
      <AuthFrame title="Levyrail">
        <p role="alert">Could not reach Levyrail.</p>
        <button
          type="button"
          onClick={() => {
            load();
          }}
        >
          Try again
        </button>
      </AuthFrame>
    );
  if (state.kind === "locked")
    return (
      <AuthFrame title="Levyrail">
        <p role="alert">This account is locked. Contact support.</p>
      </AuthFrame>
    );
  if (state.kind === "signed-out") {
    if (path === "/auth/callback")
      return (
        <AuthFrame title="Sign in to Levyrail">
          <Callback api={api} onSignedIn={signedIn} />
        </AuthFrame>
      );
    const siteKey = String(import.meta.env.VITE_TURNSTILE_SITE_KEY ?? "");
    const check =
      humanCheck ??
      turnstileCheck(
        () =>
          // The e-mail form's box, or the buttons' own once the form has given way to its answer.
          document.getElementById("human-check") ?? document.getElementById("human-check-oauth"),
        siteKey,
      );
    return (
      <AuthFrame title="Sign in to Levyrail" lead="Trust your agents. Verify their work.">
        <SignIn
          api={api}
          humanCheck={check}
          onAttempt={() => {
            forgetSignInError();
            setOauthErrorPassed(true);
          }}
        />
        <OAuthSignIn
          api={api}
          humanCheck={check}
          oauthError={oauthErrorPassed ? null : oauthError}
        />
      </AuthFrame>
    );
  }
  const { session } = state;
  // The client version is handed to someone who has no login: no app header, no Levyrail name.
  if (path === CLIENT_REPORT_PATH)
    return (
      <main key={`${session.org.id}:${session.user.id}`} id="main" tabIndex={-1} ref={main}>
        <ClientReport api={screens} />
      </main>
    );
  return (
    <>
      {/* WCAG 2.4.1: the first stop of the keyboard jumps past the header to the page. */}
      <a
        className="skip-link"
        href="#main"
        onClick={(e) => {
          // A modified click (new tab, new window) stays the browser's, as with every Link.
          if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
          e.preventDefault(); // no "#main" in the address, which the router would not know
          main.current?.focus();
        }}
      >
        Skip to content
      </a>
      <div className="shell">
        <header>
          <Link to="/" current={false}>
            <Logo size={28} />
            Levyrail
          </Link>
          {/* On a phone the account line is in the drawer: the closed header still names the client
              this session acts for (spec §6.3a). A wider screen shows it in the account line. */}
          <span className="current-client">{session.org.name}</span>
          {/* On a phone the sections open from here (styles.css hides it on a wider screen). */}
          <button
            type="button"
            className="menu-toggle"
            ref={menu.button}
            aria-label="Menu"
            aria-expanded={menu.open}
            aria-controls="sections"
            onClick={menu.toggle}
          >
            <span aria-hidden="true">{menu.open ? "✕" : "☰"}</span>
          </button>
          <nav
            id="sections"
            ref={menu.nav}
            data-open={menu.open || undefined}
            onClick={menu.chosen}
          >
            {/* The sections in groups (IA, #278 7744164532). A group with no live page is left
                out (Clients has none yet); a page joins its group behind its flag. Paths and
                names are the pages' own, so bookmarks keep working. */}
            <NavGroup id="overview" label="Overview">
              <li>
                <Link to="/start">Get started</Link>
              </li>
              {mcpEndpoint(import.meta.env.VITE_MCP_URL as string | undefined) !== null && (
                <li>
                  <Link to="/install">Install</Link>
                </li>
              )}
            </NavGroup>
            <NavGroup id="activity" label="Activity">
              <li>
                <Link to="/">Approvals</Link>
              </li>
            </NavGroup>
            <NavGroup id="agents" label="Agents">
              <li>
                <Link to="/policy">Policy</Link>
              </li>
              {templatesOn() && (
                <li>
                  <Link to={TEMPLATES_PATH}>Policy templates</Link>
                </li>
              )}
              <li>
                <Link to="/budget">Budget</Link>
              </li>
              <li>
                <Link to={WALLETS_PATH}>Wallets</Link>
              </li>
              {verifiedRateOn() && (
                <li>
                  <Link to={VERIFIED_RATE_PAGE}>Verified rate</Link>
                </li>
              )}
            </NavGroup>
            <NavGroup id="connections" label="Connections">
              <li>
                <Link to={NOTIFICATIONS_PATH}>Notifications</Link>
              </li>
            </NavGroup>
            <NavGroup id="reports" label="Reports">
              <li>
                <Link to={REPORT_PATH}>Report</Link>
              </li>
            </NavGroup>
            <NavGroup id="settings" label="Settings">
              <li>
                <Link to="/keys">API keys</Link>
              </li>
              {membersOn() && (
                <li>
                  <Link to={MEMBERS_PATH}>Members</Link>
                </li>
              )}
              {webhooksOn() && (
                <li>
                  <Link to={WEBHOOKS_PATH}>Webhooks</Link>
                </li>
              )}
            </NavGroup>
            {/* One click from every page: the switch itself keeps its own confirmation. */}
            <p className="nav-pinned">
              <Link to="/usage">Usage and kill switch</Link>
            </p>
          </nav>
          {/* On a phone, the dim layer behind the open drawer: a tap on it closes the drawer and
              goes no further (styles.css shows it only there). */}
          {menu.open && <div className="menu-scrim" aria-hidden="true" onClick={menu.dismiss} />}
          <div className="account">
            <span>
              Signed in as {session.user.email} · {session.org.name}
            </span>
            {/* Keyed by org: after a switch the list is read again for the new session. */}
            <ClientPicker
              key={session.org.id}
              api={screens}
              current={session.org.id}
              onSwitched={(next) => {
                focusAfterSwitch.current = session.org.id;
                signedIn(next);
              }}
              onUnknown={() => {
                focusAfterSwitch.current = session.org.id;
                load(true);
              }}
            />
            <button
              type="button"
              className="sign-out"
              ref={menu.after}
              onClick={() => void signOut()}
            >
              Sign out
            </button>
          </div>
          {signOutFailed && <p role="alert">Could not sign out. You are still signed in.</p>}
        </header>
        {/* Keyed by org and user: a change of tenant remounts every signed-in screen. */}
        <main key={`${session.org.id}:${session.user.id}`} id="main" tabIndex={-1} ref={main}>
          {page}
        </main>
      </div>
    </>
  );
}

/** More screens arrive in the next PRs (onboarding, keys, usage). */
function route(
  path: string,
  api: LevyrailApi &
    PlannedApi &
    AccountApi &
    BudgetApi &
    ResolutionApi &
    PolicyApi &
    PolicyPublishApi &
    PolicySaveApi &
    PolicyPreviewApi &
    PublicationApi &
    EmailCheckApi &
    NotificationsApi &
    ChatApi &
    ReportApi &
    BrandingApi &
    WalletsApi &
    AnomalyApi &
    MembersApi &
    WebhooksApi &
    WebhookDeliveriesApi &
    VerifiedRateApi &
    ReportExportApi,
  session: SignedIn,
): ReactNode {
  if (path === "/install")
    return (
      <Install
        api={api}
        endpoint={mcpEndpoint(import.meta.env.VITE_MCP_URL as string | undefined)}
      />
    );
  if (path === "/start")
    return (
      <Onboarding api={api} setup={api} userId={session.user.id} workspace={session.org.name} />
    );
  if (path === "/") return <ActionQueue api={api} />;
  if (path === "/keys") return <ApiKeys api={api} />;
  if (path === "/usage") return <UsageAndSwitch api={api} alerts={api} />;
  if (path === "/budget") return <Budget api={api} />;
  if (path === "/policy") return <PolicyScreen api={api} publish={api} />;
  if (path === PREVIEW_PATH) return <PolicyPreview api={api} />;
  if (path === TEMPLATES_PATH && templatesOn())
    return (
      <Suspense fallback={<Loading>Loading the templates…</Loading>}>
        <PolicyTemplatesPage api={api} />
      </Suspense>
    );
  if (path === EMAIL_CHECK_PATH) return <EmailCheck api={api} />;
  if (path === REPORT_PATH)
    return <Report api={api} branding={api} exporter={{ api, role: sessionRole(session) }} />;
  if (path === WALLETS_PATH) return <WalletLimits api={api} />;
  if (path === MEMBERS_PATH && membersOn()) return <Members api={api} />;
  if (path === WEBHOOKS_PATH && webhooksOn())
    return <WebhookEndpoints api={api} deliveries={api} />;
  if (path === VERIFIED_RATE_PAGE && verifiedRateOn()) return <VerifiedRate api={api} />;
  if (path === NOTIFICATIONS_PATH)
    return (
      <NotificationSettings
        api={api}
        chat={api}
        // Optional, public: the Levyrail bot's Telegram username (no "@"), set at build time; a
        // value that is not a Telegram username is not used.
        bot={import.meta.env.VITE_TELEGRAM_BOT as string | undefined}
      />
    );
  const [, id, receipt] = /^\/actions\/([^/]+)(\/receipt)?$/.exec(path) ?? [];
  if (id !== undefined) {
    try {
      const actionId = decodeURIComponent(id);
      if (receipt !== undefined)
        // The same signature check as the public receipt (Root.tsx): none unless the build names
        // this deployment's issuer, so the dashboard never says "signed" on its own.
        return (
          <ReceiptPage
            key={actionId}
            api={api}
            id={actionId}
            signatureCheck={receiptSignatureCheck()}
          />
        );
      return <ActionDetail key={actionId} api={api} id={actionId} />;
    } catch {
      // A malformed escape is not an action id: fall through to "not found".
    }
  }
  return (
    <>
      <h1>Page not found</h1>
      <p>
        <Link className="go" to="/">
          Back to approvals
        </Link>
      </p>
    </>
  );
}

/** One group of the sidebar: a list named by its label, shown above it where there is room. */
function NavGroup({ id, label, children }: { id: string; label: string; children: ReactNode }) {
  return (
    <div className="nav-group">
      <p className="nav-group-label" id={`nav-${id}`}>
        {label}
      </p>
      <ul aria-labelledby={`nav-${id}`}>{children}</ul>
    </div>
  );
}
