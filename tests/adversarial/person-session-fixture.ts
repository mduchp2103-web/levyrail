import { randomUUID } from "node:crypto";
import {
  csrfToken,
  newSessionSecret,
  sealSession,
  SESSION_COOKIE,
} from "../../apps/api/src/auth/session-cookie.js";
import type { FreshPostgres } from "../../packages/db/test/pg.js";

export const auditSessionSecret = "person-session-fixture".repeat(3);

export async function personSession(pg: FreshPostgres, orgId: string) {
  const [personId, userId, sessionId] = [randomUUID(), randomUUID(), randomUUID()];
  const { secret, secretHash } = newSessionSecret();
  await pg.adminPool.query("insert into people (id, email) values ($1, $2)", [
    personId,
    `${personId}@example.test`,
  ]);
  await pg.adminPool.query(
    `insert into users (id, org_id, display_name, person_id) values ($1, $2, 'Audit fixture', $3)`,
    [userId, orgId, personId],
  );
  await pg.adminPool.query(
    `insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
     select $1, $2, $3, $4, $5, $6, t, t + interval '8 hours' from (select clock_timestamp() as t) c`,
    [sessionId, orgId, userId, personId, secretHash, "0".repeat(64)],
  );
  return {
    personId,
    headers: {
      Cookie: `${SESSION_COOKIE}=${sealSession(auditSessionSecret, sessionId, secret)}`,
      "X-CSRF-Token": csrfToken(auditSessionSecret, sessionId),
    },
  };
}
