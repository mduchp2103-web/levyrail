// The Slack install app (api-spec §4.15; F2 §6): its two variables, its consent page and the one
// `oauth.v2.access` exchange. Pure but for the injected `fetch` (bounded, no redirect followed:
// `boundedConnectFetch`). The exchange is called once and never retried (rule 5); its errors carry
// only a code of the closed list, never the token, the secret or Slack's own text.
import { type FetchLike, OAuthError, isRecord, providerJson } from "@levyrail/oauth-core";
import { ConnectConfigError } from "./connect-providers.js";

/** The Levyrail Slack app (`LEVYRAIL_SLACK_CLIENT_ID` / `…_SECRET`). */
export interface SlackClient {
  readonly clientId: string;
  readonly clientSecret: string;
}

/** The bot scopes, exactly (F2 §6): no more is asked for and no other grant is kept. */
export const SLACK_BOT_SCOPES = ["chat:write", "im:write", "im:history"] as const;

const ID = "LEVYRAIL_SLACK_CLIENT_ID";
const SECRET = "LEVYRAIL_SLACK_CLIENT_SECRET";

/**
 * The rule of `connectClientsFromEnv` (ADR-011 §2.7): on with both variables, off (null) with
 * neither or both empty or blank; half a pair, a value that is not 8 to 512 printable characters
 * without spaces, or the secret equal to the id stops the start-up. Messages name no value.
 */
export function slackClientFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): SlackClient | null {
  const id = env[ID];
  const secret = env[SECRET];
  if (id === undefined && secret === undefined) return null;
  if (id?.trim() === "" && secret?.trim() === "") return null;
  for (const [name, value, other] of [
    [ID, id, SECRET],
    [SECRET, secret, ID],
  ] as const) {
    if (value === undefined) throw new ConnectConfigError(`${name} is required with ${other}`);
    if (!/^[!-~]{8,512}$/.test(value))
      throw new ConnectConfigError(`${name} must be 8 to 512 printable characters, no spaces`);
  }
  if (id === secret) throw new ConnectConfigError(`${SECRET} must not equal ${ID}`);
  return { clientId: id as string, clientSecret: secret as string };
}

/**
 * Why the install routes are absent although the Slack pair is set, as one fixed line for the
 * start-up log (the routes need sign-in settings and, in app.ts, the connector key); null when the
 * pair is not set or nothing is missing. Never a value of a variable.
 */
export function slackInstallOffNotice(input: {
  readonly client: SlackClient | null;
  readonly signIn: boolean;
  readonly connectorKey: boolean;
}): string | null {
  if (input.client === null) return null;
  if (!input.signIn) return "slack install off: sign-in is off";
  if (!input.connectorKey) return "slack install off: no connector key";
  return null;
}

/** Slack's consent page: the bot scopes only, no `user_scope`. */
export function slackAuthorizeUrl(input: {
  readonly clientId: string;
  readonly redirectUri: string;
  readonly state: string;
}): string {
  const u = new URL("https://slack.com/oauth/v2/authorize");
  u.searchParams.set("client_id", input.clientId);
  u.searchParams.set("scope", SLACK_BOT_SCOPES.join(","));
  u.searchParams.set("redirect_uri", input.redirectUri);
  u.searchParams.set("state", input.state);
  return u.toString();
}

/** What an accepted grant gives: the workspace and its bot token (to be sealed at once). */
export interface SlackGrant {
  readonly teamId: string;
  readonly token: string;
}

const TEAM = /^T[A-Z0-9]{2,20}$/;
const BOT_TOKEN = /^xoxb-[\x21-\x7e]{1,4091}$/;

/** True when the comma list `scope` holds each bot scope once and nothing else. */
const exactScopes = (scope: unknown): boolean => {
  if (typeof scope !== "string") return false;
  const granted = scope.split(",");
  return (
    granted.length === SLACK_BOT_SCOPES.length && SLACK_BOT_SCOPES.every((s) => granted.includes(s))
  );
};

/**
 * Exchanges `code` once. Accepted only: `ok`, a `bot` token (`xoxb-`) that does not expire, of one
 * workspace (`team.id` ^T[A-Z0-9]{2,20}$, no enterprise), granted exactly the bot scopes, with no
 * user scope or user token. Anything else is `oauth_failed`; a network error, a 5xx or a body that
 * is not JSON is `provider_unavailable` (`providerJson`).
 */
export async function exchangeSlackCode(
  input: { readonly client: SlackClient; readonly code: string; readonly redirectUri: string },
  fetch: FetchLike,
): Promise<SlackGrant> {
  const basic = Buffer.from(`${input.client.clientId}:${input.client.clientSecret}`).toString(
    "base64",
  );
  const a = await providerJson(fetch, "https://slack.com/api/oauth.v2.access", {
    method: "POST",
    headers: {
      Authorization: `Basic ${basic}`,
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: new URLSearchParams({ code: input.code, redirect_uri: input.redirectUri }).toString(),
  });
  if (!isRecord(a) || a.ok !== true || a.token_type !== "bot") throw new OAuthError("oauth_failed");
  const token = a.access_token;
  const team = isRecord(a.team) ? a.team.id : undefined;
  const user = a.authed_user;
  const accepted =
    typeof token === "string" &&
    BOT_TOKEN.test(token) &&
    typeof team === "string" &&
    TEAM.test(team) &&
    (a.enterprise === undefined || a.enterprise === null) &&
    a.is_enterprise_install !== true &&
    exactScopes(a.scope) &&
    (user === undefined ||
      (isRecord(user) && user.scope === undefined && user.access_token === undefined)) &&
    a.refresh_token === undefined &&
    a.expires_in === undefined;
  if (!accepted) throw new OAuthError("oauth_failed");
  return { teamId: team, token };
}
