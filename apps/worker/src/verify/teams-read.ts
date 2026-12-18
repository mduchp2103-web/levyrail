// The Teams read of the `connector_read` port (ADR-030 §2.1, §2.2; docs/connectors/
// teams-post-message.md §4–§5). One verifier app for all tenants: its client id and secret are
// environment variables of the worker, never a row. Two requests exist and nothing else:
//   1. `POST https://login.microsoftonline.com/{tenant}/oauth2/v2.0/token` (client credentials,
//      `.default` scope), the token kept in memory until it expires;
//   2. `GET https://graph.microsoft.com/v1.0/teams/{team}/channels/{channel}/messages/{id}`.
// No redirect, no paging link, no configurable base URL. Every stop is an `unavailable` code, never
// a pass or a fail. Nothing of the answer is kept but ids, times, a type and the SHA-256 of the
// content: the text itself never leaves this file.
import { createHash } from "node:crypto";
import type {
  ConnectorRead,
  ConnectorReadError,
  TeamsMessageObject,
  TeamsReadRequest,
} from "@levyrail/connectors-verified";
import {
  type BoundedGetOptions,
  type BoundedRead,
  boundedGet,
  boundedPostForm,
} from "@levyrail/bounded-http";

export const TEAMS_LOGIN_HOST = "login.microsoftonline.com";
export const TEAMS_GRAPH_HOST = "graph.microsoft.com";
export const TEAMS_READ_MAX_BYTES = 1024 * 1024;
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CHANNEL = /^19:[A-Za-z0-9_-]{1,100}@thread\.(?:tacv2|skype)$/;
/** A Graph message id (docs: a numeric string such as `1614618259349`). */
const MESSAGE_ID = /^[0-9]{1,20}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

/** What the connect step stored for one account: the tenant and the teams it may read (ADR-030 §2.4). */
export interface TeamsAccount {
  readonly tenantId: string;
  readonly teamIds: readonly string[];
}

export interface TeamsReadContext {
  readonly orgId: string;
  readonly account: TeamsAccount | null;
  readonly tokenIssuedAt: string;
  readonly reported: string | null;
}

type Http = {
  readonly get: typeof boundedGet;
  readonly postForm: typeof boundedPostForm;
};

export interface TeamsReadDeps {
  /** Both null or absent: no verifier app is configured, so every read ends `no_credential`. */
  readonly clientId: string | null;
  readonly clientSecret: string | null;
  readonly read: Omit<BoundedGetOptions, "allowedHosts" | "maxRedirects" | "maxBytes" | "headers">;
  /** Development and tests only: the TCP port of a local fake. */
  readonly devPort?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  /** Reads one org may make per minute: one org must not use the app's Graph limits for all. */
  readonly perOrgPerMinute?: number;
  /** After this many `401`/`403` in a row for one team, it is not read for `coolOffMs`. */
  readonly refusalsBeforeStop?: number;
  readonly coolOffMs?: number;
  readonly http?: Http;
}

class Stop extends Error {
  constructor(readonly code: ConnectorReadError) {
    super(code);
  }
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

/**
 * The reader of one worker process. It holds the tokens, the per-org budget and the refusal counts
 * in memory only; a restart forgets them, which costs one token request.
 */
export function teamsReader(deps: TeamsReadDeps) {
  const http: Http = deps.http ?? { get: boundedGet, postForm: boundedPostForm };
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const perMinute = deps.perOrgPerMinute ?? 60;
  const refusalsBeforeStop = deps.refusalsBeforeStop ?? 3;
  const coolOffMs = deps.coolOffMs ?? 5 * 60_000;
  const port = deps.devPort === undefined ? "" : `:${String(deps.devPort)}`;
  const tokens = new Map<string, { value: string; expiresAt: number }>();
  const reads = new Map<string, number[]>();
  const refused = new Map<string, { count: number; until: number; code: ConnectorReadError }>();

  const options = (host: string): Omit<BoundedGetOptions, "maxRedirects" | "headers"> => ({
    ...deps.read,
    allowedHosts: new Set([host]),
    maxBytes: TEAMS_READ_MAX_BYTES,
  });

  /** The status of a final answer and its body, or the `unavailable` code of a transport failure. */
  const settle = (r: BoundedRead): { status: number; body: Buffer | null } => {
    if (r.kind === "response") return { status: r.status, body: r.body };
    if (r.error === "http_error") return { status: r.status, body: null };
    // timeout, transport, too large: nothing was learned about the message
    throw new Stop(
      r.error === "timeout" || r.error === "transport" ? "provider_unavailable" : "read_failed",
    );
  };

  async function appToken(tenant: string, key: string): Promise<string> {
    const hit = tokens.get(tenant);
    if (hit !== undefined && hit.expiresAt > now()) return hit.value;
    if (deps.clientId === null || deps.clientSecret === null) throw new Stop("no_credential");
    const form = new URLSearchParams({
      grant_type: "client_credentials",
      client_id: deps.clientId,
      client_secret: deps.clientSecret,
      scope: "https://graph.microsoft.com/.default",
    });
    const r = settle(
      await http.postForm(
        `https://${TEAMS_LOGIN_HOST}${port}/${tenant}/oauth2/v2.0/token`,
        options(TEAMS_LOGIN_HOST),
        form,
      ),
    );
    if (r.status >= 500) throw new Stop("provider_unavailable");
    if (r.status === 429) throw new Stop("provider_unavailable");
    // The tenant has not installed the app, or a secret is wrong: a person can fix the connection.
    if (r.status !== 200 || r.body === null) {
      noteRefusal(key, "no_credential");
      throw new Stop("no_credential");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(r.body.toString("utf8"));
    } catch {
      throw new Stop("read_failed");
    }
    const value = isObj(parsed) ? str(parsed.access_token) : null;
    const seconds = isObj(parsed) && typeof parsed.expires_in === "number" ? parsed.expires_in : 0;
    if (value === null || !/^[!-~]{1,8192}$/.test(value) || !(seconds > 120))
      throw new Stop("read_failed");
    // Expire a minute early: a token that dies in flight would be a `401` that is not the tenant's.
    tokens.set(tenant, { value, expiresAt: now() + (seconds - 60) * 1000 });
    return value;
  }

  /** A refusal (with its code, which the cool-off answers with), or `null`: a good read ends the run. */
  function noteRefusal(key: string, code: ConnectorReadError | null): void {
    if (code === null) {
      refused.delete(key);
      return;
    }
    const prev = refused.get(key);
    const count = (prev?.count ?? 0) + 1;
    refused.set(key, {
      count,
      until: count >= refusalsBeforeStop ? now() + coolOffMs : (prev?.until ?? 0),
      code,
    });
  }

  function spend(orgId: string): void {
    const t = now();
    const recent = (reads.get(orgId) ?? []).filter((x) => x > t - 60_000);
    if (recent.length >= perMinute) throw new Stop("provider_unavailable");
    recent.push(t);
    reads.set(orgId, recent);
    // An org that has not read for a minute is forgotten, so the map does not grow with every org.
    if (reads.size > 256)
      for (const [k, v] of reads) if ((v[v.length - 1] ?? 0) <= t - 60_000) reads.delete(k);
  }

  async function read(
    req: TeamsReadRequest,
    ctx: TeamsReadContext,
  ): Promise<ConnectorRead<TeamsMessageObject>> {
    const { team_id: team, channel_id: channel } = req.params;
    // The plan's shapes are checked here again: nothing a payload names reaches a path unchecked.
    if (!GUID.test(team) || !CHANNEL.test(channel)) throw new Stop("read_failed");
    const account = ctx.account;
    if (account === null) throw new Stop("no_credential");
    // Check 1 (spec §4): the team is the account's, before any request, so an org cannot probe
    // teams of others.
    if (!account.teamIds.includes(team) || !GUID.test(account.tenantId))
      throw new Stop("account_mismatch");
    const context = { token_issued_at: ctx.tokenIssuedAt, reported_object_id: ctx.reported };
    // Without a reported id there is nothing to read (spec §3): no request is made.
    if (ctx.reported === null || !MESSAGE_ID.test(ctx.reported))
      return { result: "ok", context, objects: [], truncated: false };

    const key = `${account.tenantId}/${team}`;
    const stopped = refused.get(key);
    if (stopped !== undefined && stopped.until > now()) throw new Stop(stopped.code);
    spend(ctx.orgId);

    const url = `https://${TEAMS_GRAPH_HOST}${port}/v1.0/teams/${team}/channels/${channel}/messages/${ctx.reported}`;
    // A `429` is retried read-only, a bounded number of times, with exponential backoff (ADR-030
    // §2.2). `Retry-After` is not exposed by the bounded client, so it is not honoured here.
    for (let attempt = 0; ; attempt++) {
      const token = await appToken(account.tenantId, key);
      const r = settle(
        await http.get(
          url,
          {
            ...options(TEAMS_GRAPH_HOST),
            maxRedirects: 0,
            headers: { authorization: `Bearer ${token}` },
          },
          "application/json",
        ),
      );
      if (r.status === 429 && attempt < 2) {
        await sleep(500 * 2 ** attempt);
        continue;
      }
      if (r.status === 429 || r.status >= 500) throw new Stop("provider_unavailable");
      if (r.status === 404) {
        // Not a good read, so it does not end a run of refusals.
        // A `404` after a successful post is never a failure: nothing found, the judge says why.
        return { result: "ok", context, objects: [], truncated: false };
      }
      if (r.status === 401) {
        tokens.delete(account.tenantId);
        noteRefusal(key, "no_credential");
        throw new Stop("no_credential");
      }
      if (r.status === 403) {
        noteRefusal(key, "scope_missing");
        throw new Stop("scope_missing");
      }
      if (r.status !== 200 || r.body === null) throw new Stop("read_failed");
      noteRefusal(key, null);
      return { result: "ok", context, objects: [teamsMessage(r.body)], truncated: false };
    }
  }

  return {
    async read(
      req: TeamsReadRequest,
      ctx: TeamsReadContext,
    ): Promise<ConnectorRead<TeamsMessageObject>> {
      try {
        return await read(req, ctx);
      } catch (e) {
        // Never the cause: an error text could hold a header or a secret.
        return { result: "unavailable", code: e instanceof Stop ? e.code : "read_failed" };
      }
    },
  };
}

const lower = (v: string | null): string | null => (v === null ? null : v.toLowerCase());

/** The message as the judge reads it: ids, times, the type and a hash. No text (ADR-030 §2.2). */
export function teamsMessage(body: Buffer): TeamsMessageObject {
  let raw: unknown;
  try {
    raw = JSON.parse(body.toString("utf8"));
  } catch {
    throw new Stop("read_failed");
  }
  if (!isObj(raw)) throw new Stop("read_failed");
  const id = str(raw.id);
  const identity = isObj(raw.channelIdentity) ? raw.channelIdentity : {};
  const content = isObj(raw.body) ? raw.body : {};
  const from = isObj(raw.from) ? raw.from : {};
  const user = isObj(from.user) ? from.user : {};
  const application = isObj(from.application) ? from.application : {};
  const team = lower(str(identity.teamId));
  const channel = str(identity.channelId);
  const created = str(raw.createdDateTime);
  const type = str(content.contentType);
  const text = str(content.content);
  if (
    id === null ||
    team === null ||
    channel === null ||
    created === null ||
    type === null ||
    text === null
  )
    throw new Stop("read_failed");
  const hash = createHash("sha256").update(text, "utf8").digest("hex");
  if (!SHA256_HEX.test(hash)) throw new Stop("read_failed");
  return {
    id,
    team_id: team,
    channel_id: channel,
    message_type: str(raw.messageType) ?? "",
    reply_to_id: str(raw.replyToId),
    created_at: created,
    last_edited_at: str(raw.lastEditedDateTime),
    deleted_at: str(raw.deletedDateTime),
    from_id: lower(str(user.id) ?? str(application.id)),
    body_type: type,
    content_sha256: hash,
  };
}

/** A start-up refusal. Its messages name the variable and the rule, never a value. */
export class TeamsReadConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TeamsReadConfigError";
  }
}

const CLIENT_ID_VAR = "LEVYRAIL_TEAMS_CLIENT_ID";
const CLIENT_SECRET_VAR = "LEVYRAIL_TEAMS_CLIENT_SECRET";

/**
 * The worker's Teams reader from its environment (ADR-030 §2.1): neither variable set (absent or
 * blank) is off, `null`, and every Teams read ends `no_credential`; one without the other, a client
 * id that is not a GUID, or a secret that is not 8 to 512 printable characters without spaces stops
 * the start-up. One reader per process, so its tokens and budget are the process's.
 */
export function teamsReaderFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  read: TeamsReadDeps["read"],
): ReturnType<typeof teamsReader> | null {
  const id = env[CLIENT_ID_VAR];
  const secret = env[CLIENT_SECRET_VAR];
  if ((id ?? "").trim() === "" && (secret ?? "").trim() === "") return null;
  for (const [name, value, other] of [
    [CLIENT_ID_VAR, id, CLIENT_SECRET_VAR],
    [CLIENT_SECRET_VAR, secret, CLIENT_ID_VAR],
  ] as const) {
    if ((value ?? "").trim() === "")
      throw new TeamsReadConfigError(`${name} is required with ${other}`);
  }
  if (!GUID.test(id as string))
    throw new TeamsReadConfigError(`${CLIENT_ID_VAR} must be a lower-case GUID`);
  if (!/^[!-~]{8,512}$/.test(secret as string))
    throw new TeamsReadConfigError(
      `${CLIENT_SECRET_VAR} must be 8 to 512 printable characters, no spaces`,
    );
  return teamsReader({ clientId: id as string, clientSecret: secret as string, read });
}
