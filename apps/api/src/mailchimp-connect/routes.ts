// `POST /v1/connectors/mailchimp/connect` (docs/api-spec-v1.md §6.6g; docs/connectors/mailchimp.md
// §5, D-m1 to D-m4). A signed-in owner or admin pastes a Mailchimp API key, says that it can write,
// and names the audiences an agent may draft for. Levyrail makes one account read with it
// (`checks.ts`), seals it and stores the account. The org and the user come from the session, never
// from the body (hard rule 2). The key lives in the request and in the sealed row: no answer, problem,
// log line or event of this file holds it, a part of it, or its `credential_ref`.
import {
  ConnectorAccount as ConnectorAccountBody,
  MailchimpConnectRequest,
} from "@levyrail/contracts/api";
import {
  ActionError,
  type ConnectorAccount,
  ConnectorAccountExists,
  ConnectorAccountInvalid,
  type ConnectorKey,
  connectConnectorAccount,
  connectorAccountFor,
  rateLimitHit,
  sealConnectorSecret,
  uuidv7,
  withOrg,
} from "@levyrail/db";
import type { Hono } from "hono";
import type { Env } from "../auth.js";
import { requireRole } from "../auth/member-role.js";
import { tooMany } from "../auth/rate-limit.js";
import type { ApiDeps } from "../deps.js";
import { problemResponse } from "../problems.js";
import { checkBody, readBounded } from "../routes/actions.js";
import { signedInGate } from "../routes/signed-in.js";
import { type MailchimpNetwork, readAccount } from "./checks.js";

/** What the route needs beyond the session. */
export interface MailchimpConnectDeps {
  /** The sealing key; null: nothing can be connected (`503 service_unavailable`). */
  readonly key: ConnectorKey | null;
  /** Network settings of the one account read. Never a host; never a port outside development. */
  readonly network: MailchimpNetwork;
  readonly clock?: () => Date;
}

/** The body is closed at 8 KiB, as the read-only paste's (§6.6a). */
const MAX_BODY = 8 * 1024;
const HOUR = 3600;
/**
 * The bucket of `POST /v1/connectors/accounts` (§6.6a), shared on purpose: ten connects per org per
 * hour of any provider, refused ones included, so that this route is no way round that limit and no
 * oracle for testing stolen keys. `apps/api/test/mailchimp-connect.pg.test.ts` pins that the two
 * routes draw on the same count.
 */
const POSTS_PER_ORG_PER_HOUR = 10;
const bucket = (orgId: string): string => `connector_post:${orgId}`;

/** The account as the contract says it. It holds no audience id, account id or credential name. */
function bodyOf(a: ConnectorAccount): ConnectorAccountBody {
  const out = ConnectorAccountBody.safeParse({
    id: a.id,
    provider: a.provider,
    label: a.label,
    host: a.host,
    created_at: a.createdAt.toISOString(),
    revoked_at: a.revokedAt?.toISOString() ?? null,
  });
  if (!out.success) throw new Error("a connector account does not match its contract");
  return out.data;
}

export function registerMailchimpConnectRoute(
  app: Hono<Env>,
  deps: ApiDeps,
  d: MailchimpConnectDeps,
): void {
  const signedIn = signedInGate(deps);
  const clock = d.clock ?? (() => new Date());

  app.post("/v1/connectors/mailchimp/connect", async (c) => {
    // 1. The credential, CSRF and role, before anything else is read.
    const state = await signedIn(c);
    if (state instanceof Response) return state;
    const { orgId, userId, role } = state.session;
    const refusedRole = requireRole(c, role, "admin");
    if (refusedRole !== null) return refusedRole;

    // 2. The limit, counted before the body is read and refused requests included.
    const hit = await rateLimitHit(deps.db, bucket(orgId), HOUR, POSTS_PER_ORG_PER_HOUR);
    if (!hit.allowed) return tooMany(hit, clock(), HOUR);

    // 3. The body. The schema's messages name fields, never values: the key is not echoed.
    const tooLarge = () => problemResponse(c, "validation_failed", { detail: "body too large" });
    if (Number(c.req.header("Content-Length") ?? "0") > MAX_BODY) return tooLarge();
    const text = await readBounded(c.req.raw, MAX_BODY);
    if (text === null) return tooLarge();
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      return problemResponse(c, "validation_failed", { detail: "body is not JSON" });
    }
    const input = checkBody(MailchimpConnectRequest, json);
    if (input instanceof Response) return input;
    if (d.key === null)
      return problemResponse(c, "service_unavailable", {
        detail: "connecting an account is not configured",
      });

    // One live account per org, said before the key is sent anywhere. The database decides when two
    // connects race (below).
    const live = await withOrg(deps.db, orgId, (tx) => connectorAccountFor(tx, orgId, "mailchimp"));
    if (live !== null) return problemResponse(c, "connector_exists");

    // 4. The one account read, outside any transaction, before anything is stored.
    const read = await readAccount(input.secret, d.network);
    if (!read.ok) return problemResponse(c, read.code);

    const id = uuidv7();
    const { accountId, host } = read.value;
    const sealed = sealConnectorSecret(
      d.key,
      { orgId, accountId: id, provider: "mailchimp", host },
      input.secret,
    );
    try {
      const account = await connectConnectorAccount(deps.db, orgId, {
        id,
        userId,
        provider: "mailchimp",
        label: input.label,
        host,
        sealed,
        // Mailchimp keys have no scopes (docs/connectors/mailchimp.md §5).
        readScopes: null,
        providerAccountId: accountId,
        allowedObjectIds: input.audience_ids,
      });
      return c.json(bodyOf(account), 201, { "Cache-Control": "no-store" });
    } catch (e) {
      // Two connects raced, or one was replayed: the database keeps one live account.
      if (e instanceof ConnectorAccountExists) return problemResponse(c, "connector_exists");
      if (e instanceof ConnectorAccountInvalid)
        return problemResponse(c, "validation_failed", { detail: "a value is refused" });
      // The session's user left the org between the gate and the store.
      if (e instanceof ActionError && e.code === "forbidden")
        return problemResponse(c, "account_locked");
      throw e;
    }
  });
}
