// F10-1 (ADR-029 §2.3, ADR-030 §2): a Discord or Teams binding consumes a connect flow that the
// binding user began from a live session of the org. Tests that bind begin one here first.
import { createHash, randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { oauthBeginConnect } from "../src/index.js";
import { type FreshPostgres, queryRows } from "./pg.js";

const fresh = () => createHash("sha256").update(randomBytes(32)).digest("hex");

/**
 * Begins a connect flow of `provider` for `userId` of `orgId`, from a new live session of that user
 * (the user needs a person and the owner or admin role), and returns the flow's state hash for
 * `connectConnectorBinding`. Throws when the flow is not begun.
 */
export async function connectFlow(
  pgx: Pick<FreshPostgres, "admin" | "app">,
  orgId: string,
  userId: string,
  provider: "discord" | "teams",
): Promise<string> {
  const [s] = await queryRows<{ id: string }>(
    pgx.admin,
    sql`insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
        select gen_random_uuid(), u.org_id, u.id, u.person_id, ${fresh()}, ${fresh()}, t.at, t.at + interval '1 hour'
          from users u, (select clock_timestamp() as at) t
         where u.id = ${userId}::uuid and u.org_id = ${orgId}::uuid
        returning id`,
  );
  if (s === undefined) throw new Error("connectFlow: no user of this org");
  const stateHash = fresh();
  const r = await oauthBeginConnect(pgx.app, orgId, {
    userId,
    sessionId: s.id,
    provider,
    stateHash,
    host: null,
    ttlSeconds: 600,
  });
  if (r !== "begun") throw new Error(`connectFlow: ${r}`);
  return stateHash;
}
