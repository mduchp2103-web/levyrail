import { randomUUID } from "node:crypto";
import {
  csrfToken,
  newSessionSecret,
  sealSession,
  SESSION_COOKIE,
} from "../../apps/api/src/auth/session-cookie.js";
import { first } from "../../packages/db/test/pglite.js";
import type { FreshPostgres } from "../../packages/db/test/pg.js";

export const auditSessionSecret = "person-session-fixture".repeat(3);

async function newUser(pg: FreshPostgres, orgId: string) {
  const [personId, userId] = [randomUUID(), randomUUID()];
  await pg.adminPool.query("insert into people (id, email) values ($1, $2)", [
    personId,
    `${personId}@example.test`,
  ]);
  await pg.adminPool.query(
    `insert into users (id, org_id, display_name, person_id) values ($1, $2, 'Audit fixture', $3)`,
    [userId, orgId, personId],
  );
  return { personId, userId };
}

/** A session of `ofUser` and its person (an org that is erased has one person), or of a new user. */
export async function personSession(pg: FreshPostgres, orgId: string, ofUser?: string) {
  const sessionId = randomUUID();
  const { secret, secretHash } = newSessionSecret();
  const { personId, userId } =
    ofUser === undefined
      ? await newUser(pg, orgId)
      : first(
          (
            await pg.adminPool.query<{ personId: string; userId: string }>(
              `select person_id as "personId", id as "userId" from users where id = $1 and org_id = $2`,
              [ofUser, orgId],
            )
          ).rows,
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
