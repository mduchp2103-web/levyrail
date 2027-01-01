import { rateLimitedLine } from "./rate-limited.js";
import {
  lazy,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useTransition,
} from "react";
import { palettePages, useCommandPalette } from "./CommandPalette.js";
import { BottomBar } from "./BottomBar.js";
import { usePauseAll } from "./PauseAll.js";
import {
  isSettingsPath,
  OrganizationCard,
  Profile,
  PROFILE_PATH,
  SettingsFrame,
} from "./SettingsHub.js";
import {
  API_KEYS_PATH,
  APPROVALS_PATH,
  BUDGETS_PATH,
  GENERAL_PATH,
  POLICIES_PATH,
  redirectFor,
} from "./routes.js";
import { type AnomalyApi, createAnomalyApi } from "./anomaly.js";
import { ApiProblem, createApiClient, type ApiClient } from "./api.js";
import { Callback, isSignedIn, type SignedIn } from "./Callback.js";
import { ClientPicker } from "./ClientPicker.js";
import { createClientsApi } from "./clients.js";
import { createPackApi, type PackApi } from "./evidence-pack.js";
import {
  createVerificationSignatureApi,
  type VerificationSignatureApi,
} from "./verification-check.js";
import { createSessionGuard, type Outcome } from "./session-guard.js";
import {
  EMAIL_CHECK_PATH,
  EmailCheck,
  createEmailCheckApi,
  takeEmailCheckToken,
  type EmailCheckApi,
} from "./EmailCheck.js";
import { NOTIFICATIONS_PATH, NotificationSettings } from "./NotificationSettings.js";
import {
  createChatApi,
  createNotificationsApi,
  type ChatApi,
  type NotificationsApi,
} from "./notifications.js";
import { mcpEndpoint } from "./install-prompt.js";
import { useMobileMenu, usePhone } from "./mobile-menu.js";
import { createAccountApi, type AccountApi } from "./planned-account.js";
import { createLevyrailApi, type LevyrailApi } from "./levyrail-api.js";
import { receiptSignatureCheck } from "./receipt-check.js";
import { CLIENT_REPORT_PATH, REPORT_PATH } from "./report-path.js";
import { ACTIVITY_PATH, activityOn } from "./activity-path.js";
import { createVerificationApi, verificationIdOf, type VerificationApi } from "./verification.js";
import {
  createVerificationPublicationApi,
  type VerificationPublicationApi,
} from "./verification-publication.js";
import { OVERVIEW_PATH } from "./overview.js";
import { createReportExportApi, type ReportExportApi, sessionRole } from "./report-export.js";
import { createReportApi, type ReportApi } from "./report.js";
import { type BrandingApi, createBrandingApi } from "./branding.js";
import { WALLETS_PATH } from "./wallets-path.js";
import { createWalletsApi, type WalletsApi } from "./wallets.js";
import { createPlannedApi, type PlannedApi } from "./planned.js";
import { createOnboardingApi, type OnboardingApi } from "./onboarding.js";
import {
  createPolicyApi,
  createPolicySaveApi,
  type PolicyApi,
  type PolicyPublishApi,
} from "./policy.js";
import type { PolicySaveApi } from "./policy-save.js";
import { PolicyPreview, PREVIEW_PATH } from "./PolicyPreview.js";
import { TEMPLATES_PATH } from "./policy-templates.js";
import { createPolicyPreviewApi, type PolicyPreviewApi } from "./policy-preview.js";
import { createConfirmationsApi } from "./confirmations.js";
import { createPublicationApi, type PublicationApi } from "./publication.js";
import { SIGNED_OUT_TITLE, titleOf } from "./page-title.js";
import { endSplashWhenPainted } from "./splash.js";
import { go, lastMoveOf, Link, navigate, setPrefetcher, usePath } from "./router.js";
import { ReadCache, ReadCacheProvider } from "./read-cache.js";
import { readsFor } from "./page-reads.js";
// An action's page and its receipt stay in the main file: an approval leads there, from a link
// in a message, and must not wait for a second file.
import { ActionDetail } from "./ActionDetail.js";
import { ReceiptPage } from "./Receipt.js";
import { type NavItem, type NavSection, Sidebar } from "./ui/Sidebar.js";
import { Icon, type IconName } from "./ui/Icon.js";
import { TopBar } from "./ui/TopBar.js";
import { AuthFrame, Logo } from "./AuthFrame.js";
import { OAuthSignIn, prefetchProviders } from "./OAuthSignIn.js";
import { SignIn } from "./SignIn.js";
import { forgetSignInError, takeSignInError } from "./oauth-login.js";
import { createBudgetApi, type BudgetApi } from "./budget.js";
import { createBudgetDecisionsApi, type BudgetDecisionsApi } from "./budget-decisions.js";
import { createResolutionApi, type ResolutionApi } from "./resolution.js";
import { turnstileCheck, type HumanCheck } from "./turnstile.js";
import { Loading, PageSkeleton } from "./PageState.js";
import { lazyPage, PageBoundary, preloadWhenIdle } from "./lazy-page.js";

import {
  CONNECTORS_PATH,
  connectResultOwner,
  createConnectorsApi,
  type ConnectorsApi,
} from "./connectors.js";
import { createMailchimpConnectApi, type MailchimpConnectApi } from "./mailchimp-connect.js";
import { createMembersApi, type MembersApi, MEMBERS_PATH, membersOn } from "./members.js";
import {
  createWebhookDeliveriesApi,
  createWebhooksApi,
  type WebhookDeliveriesApi,
  type WebhooksApi,
  WEBHOOKS_PATH,
  webhooksOn,
} from "./webhooks.js";
import {
  createVerifiedRateApi,
  type VerifiedRateApi,
  VERIFIED_RATE_PAGE,
  verifiedRateOn,
} from "./verified-rate.js";

/**
 * Every page but the first screens (Overview, Approvals) and an action's own two (its page and its
 * receipt, where an approval leads) comes in its own file, fetched when it is first shown or when
 * the browser is idle after the first page (mobile load, PR 2).
 */
const ApiKeys = lazyPage(() => import("./ApiKeys.js").then((m) => m.ApiKeys));
const Install = lazyPage(() => import("./Install.js").then((m) => m.Install));
const Onboarding = lazyPage(() => import("./Onboarding.js").then((m) => m.Onboarding));
const Activity = lazyPage(() => import("./Activity.js").then((m) => m.Activity));
const Budget = lazyPage(() => import("./Budget.js").then((m) => m.Budget));
const UsageAndSwitch = lazyPage(() => import("./UsageAndSwitch.js").then((m) => m.UsageAndSwitch));
const PolicyScreen = lazyPage(() => import("./PolicyScreen.js").then((m) => m.PolicyScreen));
const Connectors = lazyPage(() => import("./Connectors.js").then((m) => m.Connectors));
const Members = lazyPage(() => import("./Members.js").then((m) => m.Members));
const WebhookEndpoints = lazyPage(() =>
  import("./WebhookEndpoints.js").then((m) => m.WebhookEndpoints),
);
const VerifiedRate = lazyPage(() => import("./VerifiedRate.js").then((m) => m.VerifiedRate));
// The first screens too (C12's slowness item 7): the shell is drawn from the main file, and each
// page's code is fetched when a link to it is pointed at, or when the browser is idle.
const Overview = lazyPage(() => import("./Overview.js").then((m) => m.Overview));
const ActionQueue = lazyPage(() => import("./ActionQueue.js").then((m) => m.ActionQueue));
const Report = lazyPage(() => import("./Report.js").then((m) => m.Report));
const ClientReport = lazyPage(() => import("./ClientReport.js").then((m) => m.ClientReport));
const WalletLimits = lazyPage(() => import("./WalletLimits.js").then((m) => m.WalletLimits));
const VerificationPage = lazyPage(() =>
  import("./VerificationPage.js").then((m) => m.VerificationPage),
);
const LAZY_PAGES = [
  Overview,
  ActionQueue,
  Report,
  WalletLimits,
  VerificationPage,
  ApiKeys,
  Install,
  Onboarding,
  Activity,
  Budget,
  UsageAndSwitch,
  PolicyScreen,
  Connectors,
  Members,
  WebhookEndpoints,
  VerifiedRate,
];
/** The code of the page at each fixed path, fetched ahead by the prefetcher. */
const PAGE_CODE: Partial<Record<string, { preload: () => Promise<unknown> }>> = {
  [OVERVIEW_PATH]: Overview,
  [APPROVALS_PATH]: ActionQueue,
  [ACTIVITY_PATH]: Activity,
  [API_KEYS_PATH]: ApiKeys,
  [BUDGETS_PATH]: Budget,
  [GENERAL_PATH]: UsageAndSwitch,
  [POLICIES_PATH]: PolicyScreen,
  [CONNECTORS_PATH]: Connectors,
  [MEMBERS_PATH]: Members,
  [WEBHOOKS_PATH]: WebhookEndpoints,
  [VERIFIED_RATE_PAGE]: VerifiedRate,
  [REPORT_PATH]: Report,
  [WALLETS_PATH]: WalletLimits,
  ["/install"]: Install,
  ["/start"]: Onboarding,
};

/** Only this page carries the contract package (its catalog and `describePolicy`). */
const PolicyTemplatesPage = lazy(() => import("./PolicyTemplatesPage.js"));

const CHANNEL = "levyrail-session";

type State =
  | { readonly kind: "loading" }
  | { readonly kind: "unreachable"; readonly limited?: string }
  /** `ended`: the dashboard path a session ended under (R7-12b), to say so and go back to it. */
  | { readonly kind: "signed-out"; readonly ended?: string }
  | { readonly kind: "locked" }
  | { readonly kind: "signed-in"; readonly session: SignedIn };

export interface AppProps {
  /** Tests pass their own; the browser uses same-origin fetch and the CSRF cookie. */
  readonly client?: ApiClient;
  readonly humanCheck?: HumanCheck;
}

/** How long the opening splash waits for the first kill switch read (IA v2 Pause all). */
export const PAUSE_HOLD_MS = 1500;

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
  // An old path (IA v2, routes.ts) shows its new page at once and the address follows as a
  // replace, before paint, so Back never returns to the old one.
  const addressPath = usePath();
  const moved = redirectFor(addressPath, window.location.search, window.location.hash);
  // The address and the menu follow a press at once (`livePath`); the page follows in a transition
  // (`path`), so the page shown stays drawn until the next one is ready: its code, and its first
  // reads for at most HOLD_MS (read-cache.tsx). No blank frame between two pages (C12 item 2).
  const livePath = moved === null ? addressPath : (moved.split(/[?#]/)[0] ?? addressPath);
  const [path, setPath] = useState(livePath);
  const [, startPageChange] = useTransition();
  useLayoutEffect(() => {
    if (livePath !== path)
      startPageChange(() => {
        setPath(livePath);
      });
  }, [livePath, path]);
  useLayoutEffect(() => {
    if (moved === null) return;
    // Read again: a page may have taken its query or fragment out of the address since render
    // (a connect's return, the e-mail check's token), and that must not come back.
    const { pathname, search, hash } = window.location;
    const to = redirectFor(pathname, search, hash);
    if (to !== null) navigate(to, { replace: true });
  }, [moved]);

  // WCAG 2.4.3: after a move to another page (not the first load), the focus starts at the new
  // content instead of staying on the link that was pressed. A screen that put the focus inside
  // its content itself (its effects run first) keeps it.
  const main = useRef<HTMLElement>(null);
  const focusedPath = useRef(path);
  const scrolledPath = useRef(path);
  useLayoutEffect(() => {
    if (scrolledPath.current === path) return;
    scrolledPath.current = path;
    // A new page lands at its top; Back and Forward go where that entry was left (C12 8102775507).
    // The browser's own restoring is off: it ran before the next page was drawn.
    const move = lastMoveOf();
    if (move.kind !== "replace") {
      try {
        window.scrollTo(0, move.kind === "pop" ? move.scrollY : 0);
      } catch {
        // jsdom has no scrolling; a browser always has it
      }
    }
  }, [path]);
  useEffect(() => {
    if (focusedPath.current === path) return;
    focusedPath.current = path;
    if (main.current === null || main.current.contains(document.activeElement)) return;
    // Without scrolling: focusing <main> would put its top under the sticky top bar.
    main.current.focus({ preventScroll: true });
  }, [path]);
  useEffect(() => {
    if ("scrollRestoration" in window.history) window.history.scrollRestoration = "manual";
  }, []);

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
  // The server ended the session under an open page (R7-12b): the sign-in card says so, and a
  // sign-in by the e-mail's code on this tab goes back to that page. Only a path of this dashboard,
  // never another origin. The page's other requests meet a 401 too: the first one decides, and the
  // later ones keep what it said.
  const endedUnder = useCallback(() => {
    base.resetScope();
    const here = `${window.location.pathname}${window.location.search}`;
    const back =
      here.startsWith("/") && !here.startsWith("//") && !here.startsWith("/auth")
        ? here
        : undefined;
    // A path that is not one to go back to (`/auth/…`, `//…`) still gets the line; the sign-in
    // then opens the Overview (C7 S1 on #2665).
    setState((s) =>
      s.kind === "signed-out"
        ? s
        : s.kind !== "signed-in"
          ? { kind: "signed-out" }
          : { kind: "signed-out", ended: back ?? OVERVIEW_PATH },
    );
  }, [base]);
  const lock = useCallback(() => {
    base.resetScope();
    setState({ kind: "locked" });
  }, [base]);
  const loadLatest = useRef<(quiet?: boolean) => void>(() => undefined);
  const guard = useMemo(
    () =>
      createSessionGuard(base, {
        ended: endedUnder,
        locked: lock,
        check: () => {
          loadLatest.current(true);
        },
      }),
    [base, endedUnder, lock],
  );
  const api = guard.client;
  const planned = useMemo(() => createPlannedApi(api), [api]);
  const screens = useMemo(
    () => ({
      ...createLevyrailApi(api),
      ...planned,
      ...createAccountApi(api),
      ...createBudgetApi(api),
      ...createBudgetDecisionsApi(api),
      ...createResolutionApi(api),
      ...createPolicyApi(api),
      ...createPolicySaveApi(api),
      ...createPolicyPreviewApi(api),
      ...createPublicationApi(api),
      ...createConfirmationsApi(api),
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
      ...createConnectorsApi(api),
      ...createMailchimpConnectApi(api),
      ...createWebhooksApi(api),
      ...createWebhookDeliveriesApi(api),
      ...createVerifiedRateApi(api),
      ...createVerificationApi(api),
      ...createVerificationPublicationApi(api),
      ...createReportExportApi(api),
      ...createPackApi(api),
      // The owner's check of a verification's signature: none when the build names no issuer.
      verificationSignature: createVerificationSignatureApi(api),
    }),
    [api, planned],
  );
  // "Pause all agents" in the top bar and the paused banner on every page (IA v2, PauseAll.tsx).
  const pause = usePauseAll(
    screens,
    path,
    state.kind === "signed-in" ? `${state.session.org.id}:${state.session.user.id}` : null,
  );

  // Ctrl+K: go to any page of the sidebar by name (IA v2, CommandPalette.tsx).
  const palette = useCommandPalette(
    palettePages([
      ...navSections(livePath),
      // The sidebar's pinned link, last.
      {
        id: "pinned",
        items: [
          { href: GENERAL_PATH, label: "General", icon: <Icon name="power" /> },
          // Not in the sidebar since the Overview's Recommendations card (C12 7998761033): its way
          // in is that card, the empty Approvals queue and this palette.
          { href: "/start", label: "Get started", icon: <Icon name="start" /> },
        ],
      },
    ]),
    go,
    state.kind === "signed-in" ? `${state.session.org.id}:${state.session.user.id}` : null,
  );

  // The opening splash ends once the first screen past the session check has painted (splash.ts).
  // Signed in, it also waits for the first kill switch read, at most PAUSE_HOLD_MS: a paused org's
  // banner is then in the first paint and moves nothing (C12, #1867 S1).
  const [pauseHoldOver, setPauseHoldOver] = useState(false);
  useEffect(() => {
    if (state.kind !== "signed-in") return;
    const t = window.setTimeout(() => {
      setPauseHoldOver(true);
    }, PAUSE_HOLD_MS);
    return () => {
      window.clearTimeout(t);
    };
  }, [state.kind]);
  // Until then the page is laid out but not shown (visibility: hidden), so the banner arriving
  // above it moves nothing anyone sees (CLS 0); its own reads run meanwhile.
  const holding = state.kind === "signed-in" && !pause.settled && !pauseHoldOver;
  useEffect(() => {
    if (state.kind === "loading" || holding) return;
    endSplashWhenPainted();
  }, [state.kind, holding]);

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
              const limited = rateLimitedLine(err);
              if (!quiet)
                setState(
                  limited === null ? { kind: "unreachable" } : { kind: "unreachable", limited },
                );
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
  // F13-28: the callback page removes the token from the address at once, then may ask a question;
  // while it holds the link, a refocus or another tab's message must not reload the session under it.
  const callbackHolds = useRef(false);
  const signingIn = () =>
    callbackHolds.current ||
    (window.location.pathname === "/auth/callback" && window.location.hash.includes("token="));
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
    (session: SignedIn, home = OVERVIEW_PATH) => {
      base.resetScope();
      forgetSignInError();
      setSignOutFailed(false);
      setState({ kind: "signed-in", session });
      navigate(home, { replace: true }); // Back must not return to the used sign-in link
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

  const menu = useMobileMenu(livePath);
  const phone = usePhone();
  // The open state sits on the sections the ☰ controls (aria-controls), set before paint; the
  // drawer's CSS reads it there. C12's Sidebar renders that nav, so it is set on the element.
  useLayoutEffect(() => {
    document.getElementById("sections")?.toggleAttribute("data-open", menu.open);
  });
  // Once signed in and the first page is up, fetch the code of the other pages while idle, so a
  // later tap on a section does not wait for it (on a phone, over a slow network).
  const inSession = state.kind === "signed-in";
  useEffect(() => (inSession ? preloadWhenIdle(LAZY_PAGES) : undefined), [inSession]);
  // The page itself does not depend on the ☰ menu: kept as the same element while the menu opens
  // and closes, React leaves the page as it is instead of rendering it again.
  const page = useMemo(
    () =>
      state.kind === "signed-in" && path !== CLIENT_REPORT_PATH
        ? route(path, screens, state.session)
        : null,
    [path, screens, state],
  );

  // The session's read cache (read-cache.tsx): a new one for each signed-in user and org, so
  // nothing read under one tenant is drawn under another.
  const sessionKey =
    state.kind === "signed-in" ? `${state.session.org.id}:${state.session.user.id}` : null;
  const cache = useMemo(() => (sessionKey === null ? null : new ReadCache()), [sessionKey]);
  // A link pointed at, focused or pressed fetches its page's code and starts its reads.
  useEffect(() => {
    if (cache === null) return undefined;
    setPrefetcher((to) => {
      const target = to.split(/[?#]/)[0] ?? to;
      PAGE_CODE[target]?.preload().catch(() => undefined);
      for (const [key, read] of readsFor(target, screens)) void cache.load(key, read);
    });
    return () => {
      setPrefetcher(null);
    };
  }, [cache, screens]);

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
        <p role="alert">{state.limited ?? "Could not reach Levyrail."}</p>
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
          <Callback
            api={api}
            // A fresh sign-in opens the home page, the Overview (coordinator 7835787166); a client
            // switch stays on the action list.
            onSignedIn={(session) => {
              signedIn(session, OVERVIEW_PATH);
            }}
            // F13-28: a live session is named before a link replaces it, and can be kept.
            sessionMayBeLive={() => base.hasSessionCookie?.() !== false}
            checkSession={() => base.request<unknown>("GET", "/v1/session")}
            onHolding={(holding) => {
              callbackHolds.current = holding;
            }}
            onStay={() => {
              navigate(OVERVIEW_PATH, { replace: true }); // through the router (review of #2755, nit 5)
              load();
            }}
          />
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
        {state.ended !== undefined && (
          <p role="status" className="session-ended">
            Your session ended, so nothing more was recorded. Sign in again.
          </p>
        )}
        <SignIn
          api={api}
          humanCheck={check}
          onAttempt={() => {
            forgetSignInError();
            setOauthErrorPassed(true);
          }}
          // The e-mail's code signs in as its link does: the Overview, as after the callback; after
          // a session that ended under a page, that page (R7-12b).
          onSignedIn={(session) => {
            signedIn(session, state.ended ?? OVERVIEW_PATH);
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
        <Suspense fallback={<PageSkeleton />}>
          <ClientReport api={screens} />
        </Suspense>
      </main>
    );
  // Who is signed in, the clients and Sign out, in one place only: at the foot of the drawer on a
  // phone and from 960px alike: the foot of the menu (web-v3, shell.html).
  // The workspace (and, for an agency, the client) this session acts for, at the head of the menu
  // in the order of the drawer's keyboard ring the way to another client stays at the foot, before Sign out (C12's shell.html: "Nothing says which client you are looking
  // at" was item 02 of today's screens).
  const workspace = (
    <div className="lr-workspace">
      <span className="lr-workspace-mark" aria-hidden="true">
        {initials(session.org.name)}
      </span>
      <span className="lr-workspace-name" title={session.org.name}>
        {session.org.name}
      </span>
    </div>
  );
  // Who is signed in and Sign out, at the foot of the menu at every width; a long address ends in
  // "…" inside the column, its whole text in the title (C12 8101278864).
  const account = (
    <div className="account">
      <span className="lr-account-mark" aria-hidden="true">
        {initials(session.user.email)}
      </span>
      <span className="lr-account-who" title={`${session.user.email} · ${session.org.name}`}>
        Signed in as {session.user.email} · {session.org.name}
      </span>
      {/* Keyed by org: after a switch the list is read again for the new session. */}
      <ClientPicker
        key={session.org.id}
        api={screens}
        current={session.org.id}
        onSwitched={(next) => {
          focusAfterSwitch.current = session.org.id;
          // A new client opens on its approvals queue, as before IA v2.
          signedIn(next, APPROVALS_PATH);
        }}
        onUnknown={() => {
          focusAfterSwitch.current = session.org.id;
          load(true);
        }}
      />
      <button type="button" className="sign-out" ref={menu.after} onClick={() => void signOut()}>
        Sign out
      </button>
    </div>
  );
  const pageName = titleOf(livePath).replace(/ · Levyrail$/, "");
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
      <div className="lr-app lr-app--banner">
        {/* The sections, the workspace, the ☰ and the account in one banner (C12's Sidebar and
            TopBar). From 960px the Sidebar is the column on the left and the TopBar runs above
            the page; below, the column is the drawer the ☰ opens. One Sidebar in the page, so
            every link is there once. */}
        <header className="lr-app-banner">
          <div
            className="lr-app-side"
            ref={(el) => {
              menu.nav.current = el;
            }}
            onClick={menu.chosen}
          >
            <Sidebar
              id="sections"
              brand={
                <Link to={OVERVIEW_PATH} current={false} className="lr-brand">
                  <Logo size={28} />
                  <span className="lr-brand-name">Levyrail</span>
                </Link>
              }
              sections={navSections(livePath)}
              pinned={{
                href: GENERAL_PATH,
                label: "General",
                current: livePath === GENERAL_PATH,
                icon: <Icon name="power" />,
              }}
              onNavigate={(href, e) => {
                e.preventDefault();
                go(href);
              }}
              workspace={workspace}
              footer={account}
            />
          </div>
          <div
            className="lr-app-top"
            ref={(el) => {
              // The ☰ is the TopBar's button: the menu's focus ring and Esc reach it here.
              menu.button.current = el?.querySelector<HTMLButtonElement>(".lr-topbar-menu") ?? null;
            }}
          >
            <TopBar
              menu={{ open: menu.open, onToggle: menu.toggle, controls: "sections" }}
              /* On a phone the account line is in the drawer: the closed bar still names the
                 client this session acts for (spec §6.3a). */
              switcher={<span className="current-client">{session.org.name}</span>}
              /* From 960px: where you are, the workspace and the page (shell.html). */
              title={
                <span className="lr-crumb">
                  <span className="lr-crumb-org">{session.org.name}</span>
                  <span className="lr-crumb-sep" aria-hidden="true">
                    /
                  </span>
                  {/* Drawn from the attribute (v3-shell.css): the page's own h1 names it, so the
                      trail adds no second text of it to the page. */}
                  <span className="lr-crumb-page" data-page={pageName} aria-hidden="true" />
                </span>
              }
              actions={
                <>
                  {palette.button}
                  {pause.button}
                </>
              }
            />
            {signOutFailed && <p role="alert">Could not sign out. You are still signed in.</p>}
          </div>
        </header>
        {/* On a phone, the dim layer behind the open drawer: a tap on it closes the drawer and
            goes no further (styles.css shows it only there). */}
        {menu.open && <div className="menu-scrim" aria-hidden="true" onClick={menu.dismiss} />}
        {/* Keyed by org and user: a change of tenant remounts every signed-in screen. */}
        <main
          key={`${session.org.id}:${session.user.id}`}
          id="main"
          tabIndex={-1}
          ref={main}
          className="lr-app-content lr-app-page"
          data-holding={holding || undefined}
          aria-busy={holding || undefined}
        >
          {pause.banner}
          {pause.dialog}
          {/* One Suspense for every page, outside the keyed boundary: a page change is a
              transition, so while the next page's code or first reads are on their way the page
              shown stays drawn (no "Loading" frame). Keyed by path: a page that did not load
              leaves nothing behind for the next one. */}
          <ReadCacheProvider cache={cache ?? new ReadCache()}>
            <Suspense fallback={<PageSkeleton />}>
              {isSettingsPath(path) ? (
                // The hub's list of sections stays drawn while a section's page loads.
                <SettingsFrame>
                  <PageBoundary key={path}>{page}</PageBoundary>
                </SettingsFrame>
              ) : (
                <PageBoundary key={path}>{page}</PageBoundary>
              )}
            </Suspense>
          </ReadCacheProvider>
        </main>
        {/* Outside main: main is hidden while the first kill switch read is out (PAUSE_HOLD_MS). */}
        {palette.dialog}
        {/* A phone's bar at the foot (styles.css shows it up to 768px). Not drawn where the window
            cannot be measured (a test's DOM), so its links never double the sidebar's there. */}
        {phone && typeof window.matchMedia === "function" && (
          <BottomBar path={livePath} menuOpen={menu.open} onMenu={menu.toggle} />
        )}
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
    BudgetDecisionsApi &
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
    ConnectorsApi &
    MailchimpConnectApi &
    WebhooksApi &
    WebhookDeliveriesApi &
    VerifiedRateApi &
    VerificationApi &
    VerificationPublicationApi &
    ReportExportApi &
    PackApi &
    OnboardingApi & { readonly verificationSignature: VerificationSignatureApi | undefined },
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
  if (path === OVERVIEW_PATH)
    return <Overview api={api} who={`${session.org.id}:${session.user.id}`} />;
  if (path === ACTIVITY_PATH && activityOn()) return <Activity api={api} />;
  if (path === APPROVALS_PATH) return <ActionQueue api={api} />;
  if (path === API_KEYS_PATH) return <ApiKeys api={api} />;
  if (path === GENERAL_PATH)
    return (
      <UsageAndSwitch
        api={api}
        alerts={api}
        title="General"
        lead={(usage) => (
          <OrganizationCard
            session={session}
            plan={
              usage.kind === "ready"
                ? { kind: "ready", name: usage.value.plan }
                : { kind: usage.kind }
            }
          />
        )}
      />
    );
  if (path === PROFILE_PATH) return <Profile session={session} />;
  if (path === BUDGETS_PATH) return <Budget api={api} />;
  if (path === POLICIES_PATH) return <PolicyScreen api={api} publish={api} />;
  if (path === PREVIEW_PATH) return <PolicyPreview api={api} />;
  if (path === TEMPLATES_PATH)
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
  if (path === CONNECTORS_PATH)
    return <Connectors api={api} owner={connectResultOwner(session.org.id, session.user.id)} />;
  if (path === WEBHOOKS_PATH && webhooksOn())
    return <WebhookEndpoints api={api} deliveries={api} />;
  if (path === VERIFIED_RATE_PAGE && verifiedRateOn()) return <VerifiedRate api={api} />;
  const verification = verificationIdOf(path);
  if (verification !== undefined)
    return (
      <VerificationPage
        key={verification}
        api={api}
        id={verification}
        pack={api}
        signatureCheck={api.verificationSignature}
        publication={api}
      />
    );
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
            pack={api}
          />
        );
      return <ActionDetail key={actionId} api={api} id={actionId} clientSwitch />;
    } catch {
      // A malformed escape is not an action id: fall through to "not found".
    }
  }
  return (
    <>
      <h1>Page not found</h1>
      <p>There is no page at this address.</p>
      <p>
        <Link className="go" to={APPROVALS_PATH}>
          Back to approvals
        </Link>
      </p>
    </>
  );
}

/**
 * The sections in groups (IA v2, C12's nav map: levyrail-ops #4 7857355028 §1, 7860429603). Items
 * whose page is not live are left out, never greyed: a page joins behind its flag, and a group
 * with nothing left is not drawn. A detail page marks the item it sits under.
 */
function navSections(path: string): NavSection[] {
  const under = (href: string) =>
    path === href ||
    path.startsWith(`${href}/`) ||
    // An action's page and its receipt (/actions/<id>/receipt) sit under Activity, or under
    // Approvals while Activity is off.
    (href === (activityOn() ? ACTIVITY_PATH : APPROVALS_PATH) && path.startsWith("/actions/"));
  const item = (href: string, label: string, icon: IconName): NavItem => ({
    href,
    label,
    current: under(href),
    icon: <Icon name={icon} />,
  });
  const groups: { id: string; label?: string; items: (NavItem | false)[] }[] = [
    {
      id: "home",
      items: [
        item(OVERVIEW_PATH, "Overview", "overview"),
        item(APPROVALS_PATH, "Approvals", "approvals"),
        activityOn() && item(ACTIVITY_PATH, "Activity", "activity"),
      ],
    },
    {
      id: "agents",
      label: "Agents",
      items: [
        verifiedRateOn() && item(VERIFIED_RATE_PAGE, "Verified rate", "agents"),
        item(POLICIES_PATH, "Policies", "policy"),
      ],
    },
    {
      id: "connect",
      label: "Connect",
      items: [
        item(CONNECTORS_PATH, "Connections", "connectors"),
        // Only with an MCP address: without one the page has nothing to install.
        mcpEndpoint(import.meta.env.VITE_MCP_URL as string | undefined) !== null &&
          item("/install", "Install", "terminal"),
      ],
    },
    {
      // An org with no clients has Reports here (7860429603 Q1); the Clients group comes with
      // its page.
      id: "spend",
      label: "Spend",
      items: [
        item(BUDGETS_PATH, "Budgets", "budget"),
        item(WALLETS_PATH, "Wallets", "wallet"),
        item(REPORT_PATH, "Reports", "reports"),
      ],
    },
    {
      id: "organization",
      label: "Organization",
      items: [
        membersOn() && item(MEMBERS_PATH, "Members", "users"),
        item(API_KEYS_PATH, "API keys", "keys"),
        webhooksOn() && item(WEBHOOKS_PATH, "Webhooks", "webhook"),
        // Until the Settings hub (PR2) has its own section for them.
        item(NOTIFICATIONS_PATH, "Approval channels", "notifications"),
      ],
    },
  ];
  const sections = groups
    .map((g) => ({
      id: g.id,
      ...(g.label !== undefined ? { label: g.label } : {}),
      items: g.items.filter((i): i is NavItem => i !== false),
    }))
    .filter((g) => g.items.length > 0);
  // One current item: when a page sits under two listed items, the item with the longest address
  // is the current one.
  const longest = sections
    .flatMap((g) => g.items)
    .filter((i) => i.current)
    .reduce<string | null>(
      (best, i) => (best === null || i.href.length > best.length ? i.href : best),
      null,
    );
  return sections.map((g) => ({
    ...g,
    items: g.items.map((i) => (i.current && i.href !== longest ? { ...i, current: false } : i)),
  }));
}

/** Two letters for a name's mark: "Northwind Studio" → "NS", "dev@example.test" → "DE". */
function initials(name: string): string {
  const words = name
    .replace(/@.*$/, "")
    .split(/[\s._-]+/)
    .filter((w) => w.length > 0);
  const two =
    words.length >= 2
      ? `${words[0]?.[0] ?? ""}${words[1]?.[0] ?? ""}`
      : (words[0] ?? "").slice(0, 2);
  return two.toUpperCase();
}
