// The Slack installation of an org (api-spec §4.15; F2 §6): start, callback, read and revoke, on
// the model of the connect buttons (connect-oauth.ts). The tenant is the session's, written into
// the flow at `start`; the callback has no session cookie: the flow is found by its state and the
// browser binding cookie, and the store's `complete` checks the flow's session again (hard rule
// 2). The bot token lives only in the callback, then sealed; it is never logged or answered.
import { OAuthCallbackQuery } from "@levyrail/contracts/api";
import { type ConnectorKey, type SealedSecret, uuidv7 } from "@levyrail/db";
import { type FetchLike, OAuthError, newState, sameToken, sha256Hex } from "@levyrail/oauth-core";
import type { Context, Hono } from "hono";
import { z } from "zod";
import type { Env } from "../auth.js";
import { requireRole } from "../auth/member-role.js";
import { OAUTH_COOKIE, OAUTH_COOKIE_CLEAR, oauthCookie } from "../auth/oauth-login.js";
import type { ApiDeps } from "../deps.js";
import { problemResponse } from "../problems.js";
import { checkBody, readBounded } from "./actions.js";
import { DEADLINE, EXCHANGE_DEADLINE_MS, withinDeadline } from "./provider-deadline.js";
import { type ActiveSession, signedInGate } from "./signed-in.js";
import {
  type SlackClient,
  type SlackGrant,
  exchangeSlackCode,
  slackAuthorizeUrl,
} from "./slack-install-provider.js";

/** The org's live installation, as the read answers it (never the token). */
export interface SlackInstallationView {
  readonly id: string;
  readonly teamId: string;
  readonly installedAt: Date;
}

/** `start`: the flow is stored, or the session ended / the org is locked, or Slack is installed. */
export type SlackInstallBegin = "begun" | "not_allowed" | "org_has_installation";

/** The one call that consumes the flow and stores the installation (issue #1123 item 4). */
export type SlackInstallOutcome =
  "installed" | "flow_invalid" | "not_allowed" | "org_has_installation" | "team_taken";

/**
 * C1's functions behind one port (issue #1123; `slackInstallationFor` and
 * `revokeSlackInstallation` of 0087): the adapter comes with the routes, tests use a fake.
 */
export interface SlackInstallStore {
  /** Under the session's org: `oauth_connect_allowed`, then the flow (state hash, ≤ 10 minutes). */
  begin(
    orgId: string,
    flow: {
      readonly userId: string;
      readonly sessionId: string;
      readonly stateHash: string;
      readonly ttlSeconds: number;
    },
  ): Promise<SlackInstallBegin>;
  /** No org context: the state hash is the credential. Consumes nothing. */
  find(stateHash: string): Promise<{ readonly orgId: string } | null>;
  /** Consumes the flow first, checks its session again, then installs as the flow's user. */
  complete(input: {
    readonly stateHash: string;
    readonly id: string;
    readonly orgId: string;
    readonly teamId: string;
    readonly sealed: SealedSecret;
  }): Promise<SlackInstallOutcome>;
  /** The org's live installation, or null (under its row-level security). */
  live(orgId: string): Promise<SlackInstallationView | null>;
  /** Revokes the org's installation `installationId` as `userId` (idempotent by state). */
  revoke(
    orgId: string,
    input: { readonly userId: string; readonly installationId: string },
  ): Promise<void>;
}

/** A flow lives 10 minutes (§6.6b, as the connect buttons). */
export const SLACK_FLOW_TTL_SECONDS = 600;

/** What the seal binds (AAD `slack-installation:<org id>:<installation id>:<team id>`). */
export interface SlackSealBinding {
  readonly orgId: string;
  readonly installationId: string;
  readonly teamId: string;
}

/** C1's seal of a bot token with the connector key (packages/db), as the app wires it. */
export type SlackSeal = (
  key: ConnectorKey,
  binding: SlackSealBinding,
  token: string,
) => SealedSecret;

/** What the routes need. Absent from the app (404) unless Slack, the key and sign-in are wired. */
export interface SlackInstallDeps {
  readonly client: SlackClient;
  readonly store: SlackInstallStore;
  /** The call to Slack: bounded in time, no redirect followed (`boundedConnectFetch`). */
  readonly fetch: FetchLike;
  /** The web's origin: the callback URL and the settings page (configuration, never `Host`). */
  readonly appOrigin: string;
  /**
   * The session gate (cookie and CSRF on every method, the read too). The app passes `{ deps }`
   * and each route calls `signedInGate(deps)` inline, where the CSRF drift scan sees it.
   */
  readonly signedIn:
    ((c: Context<Env>) => Promise<ActiveSession | Response>) | { readonly deps: ApiDeps };
  /** Seals the bot token for exactly this binding, with the connector key (packages/db). */
  readonly sealInstallation: (binding: SlackSealBinding, token: string) => SealedSecret;
  readonly logger?: ApiDeps["logger"];
  /** One deadline for the exchange with Slack, ms (default 8 000, below the request's limit). */
  readonly exchangeDeadlineMs?: number;
}

/** The closed list after `/settings/notifications?error=` (api-spec §4.15). */
type SlackInstallError =
  | "oauth_failed"
  | "provider_unavailable"
  | "slack_already_installed"
  | "slack_team_taken"
  | "account_locked";

const FAILED: Record<Exclude<SlackInstallOutcome, "installed">, SlackInstallError> = {
  flow_invalid: "oauth_failed",
  not_allowed: "account_locked",
  org_has_installation: "slack_already_installed",
  team_taken: "slack_team_taken",
};

export const slackCallbackUrl = (appOrigin: string): string =>
  `${appOrigin}/v1/chat/slack/install/callback`;

const NO_STORE = { "Cache-Control": "no-store" };

/** `start` takes no body: an empty one or `{}`, anything else is `400 validation_failed`. */
const NoBody = z.object({}).strict();
const MAX_BODY = 1024;

export function registerSlackInstallRoutes(app: Hono<Env>, slack: SlackInstallDeps): void {
  const { appOrigin, store } = slack;
  const gate = slack.signedIn;

  app.post("/v1/chat/slack/install", async (c) => {
    const state = typeof gate === "function" ? await gate(c) : await signedInGate(gate.deps)(c);
    if (state instanceof Response) return state;
    // ADR-017 §2.2: installing the workspace needs `admin`, read before the body or a flow.
    const refused = requireRole(c, state.session.role, "admin");
    if (refused !== null) return refused;
    // The tenant is the session's only (hard rule 2).
    const { orgId, userId } = state.session;
    // No body (api-spec §4.15); requests are strict, so `{"org_id":…}` is refused, never ignored.
    const text = await readBounded(c.req.raw, MAX_BODY);
    if (text === null) return problemResponse(c, "validation_failed", { detail: "body too large" });
    let json: unknown;
    try {
      json = text.trim() === "" ? {} : JSON.parse(text);
    } catch {
      return problemResponse(c, "validation_failed", { detail: "body is not JSON" });
    }
    const none = checkBody(NoBody, json);
    if (none instanceof Response) return none;
    const { state: flowState, stateHash } = newState();
    const begun = await store.begin(orgId, {
      userId,
      sessionId: state.sessionId,
      stateHash,
      ttlSeconds: SLACK_FLOW_TTL_SECONDS,
    });
    if (begun === "org_has_installation") return problemResponse(c, "slack_already_installed");
    // The session ended or the org was locked after the gate: no flow, no consent page.
    if (begun === "not_allowed") return problemResponse(c, "account_locked");
    const authorize_url = slackAuthorizeUrl({
      clientId: slack.client.clientId,
      redirectUri: slackCallbackUrl(appOrigin),
      state: flowState,
    });
    return c.json({ authorize_url }, 200, {
      ...NO_STORE,
      // Lax: Slack's redirect back is a top-level GET from another site (ADR-011 §2.1).
      "Set-Cookie": `${OAUTH_COOKIE}=${flowState}; Path=/; Max-Age=${String(SLACK_FLOW_TTL_SECONDS)}; HttpOnly; Secure; SameSite=Lax`,
    });
  });

  // Every answer goes back to the configured origin's settings page, never to a request value.
  const to = (query: string) =>
    new Response(null, {
      status: 303,
      headers: {
        Location: `${appOrigin}/settings/notifications?${query}`,
        ...NO_STORE,
        "Set-Cookie": OAUTH_COOKIE_CLEAR,
      },
    });
  const failed = (code: SlackInstallError) => to(`error=${code}`);
  const dbError = () => {
    // Never the error itself: it may carry a row.
    slack.logger?.error("slack install callback: database error");
    return failed("oauth_failed");
  };

  app.get("/v1/chat/slack/install/callback", async (c) => {
    const query = OAuthCallbackQuery.safeParse(c.req.query());
    if (!query.success) return failed("oauth_failed");
    const { code, state, error } = query.data;
    // 1. This browser started this flow, before any database read or call to Slack.
    const cookie = oauthCookie(c.req.header("Cookie"));
    if (state === undefined || !sameToken(cookie, state)) return failed("oauth_failed");
    if (error !== undefined || code === undefined) return failed("oauth_failed");
    // 2. The flow: its org, for which the token is sealed.
    const stateHash = sha256Hex(state);
    let flow: { readonly orgId: string } | null;
    try {
      flow = await store.find(stateHash);
    } catch {
      return dbError();
    }
    if (flow === null) return failed("oauth_failed");
    // 3. The grant: one call, never retried (rule 5).
    let grant: SlackGrant;
    try {
      const got = await withinDeadline(slack.exchangeDeadlineMs ?? EXCHANGE_DEADLINE_MS, () =>
        exchangeSlackCode(
          { client: slack.client, code, redirectUri: slackCallbackUrl(appOrigin) },
          slack.fetch,
        ),
      );
      if (got === DEADLINE) return failed("provider_unavailable");
      grant = got;
    } catch (e) {
      const unavailable = e instanceof OAuthError && e.code === "provider_unavailable";
      return failed(unavailable ? "provider_unavailable" : "oauth_failed");
    }
    // 4. Sealed for the flow's org, stored in the one call that checks the flow's session.
    const id = uuidv7();
    let sealed: SealedSecret;
    try {
      sealed = slack.sealInstallation(
        { orgId: flow.orgId, installationId: id, teamId: grant.teamId },
        grant.token,
      );
    } catch {
      // Its own fixed line, never the error: a seal failure may carry the token.
      slack.logger?.error("slack install callback: seal error");
      return failed("oauth_failed");
    }
    let outcome: SlackInstallOutcome;
    try {
      outcome = await store.complete({
        stateHash,
        id,
        orgId: flow.orgId,
        teamId: grant.teamId,
        sealed,
      });
    } catch {
      return dbError();
    }
    return outcome === "installed" ? to("slack=installed") : failed(FAILED[outcome]);
  });

  app.get("/v1/chat/slack/installation", async (c) => {
    const state = typeof gate === "function" ? await gate(c) : await signedInGate(gate.deps)(c);
    if (state instanceof Response) return state;
    const live = await store.live(state.session.orgId);
    const installation =
      live === null
        ? null
        : { id: live.id, team_id: live.teamId, installed_at: live.installedAt.toISOString() };
    return c.json({ installation }, 200, NO_STORE);
  });

  app.delete("/v1/chat/slack/installation", async (c) => {
    const state = typeof gate === "function" ? await gate(c) : await signedInGate(gate.deps)(c);
    if (state instanceof Response) return state;
    // ADR-017 §2.2: removing the installation needs `admin`; reading it stays open to every role.
    const refused = requireRole(c, state.session.role, "admin");
    if (refused !== null) return refused;
    const { orgId, userId } = state.session;
    // Idempotent by state: no live installation is the answer a revoke gives.
    const live = await store.live(orgId);
    if (live !== null) await store.revoke(orgId, { userId, installationId: live.id });
    return c.json({ installation: null }, 200, NO_STORE);
  });
}
