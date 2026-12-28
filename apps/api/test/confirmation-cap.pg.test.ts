// REAL POSTGRES, C-3: `POST …/confirmations` over HTTP answers `429 rate_limited` with `Retry-After`
// once one version was confirmed ten times in a day, and still takes a withdrawal. Two agencies.
import { randomUUID } from "node:crypto";
import { ConfirmationV1 } from "@levyrail/contracts/api";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Client, confirmationWorld } from "../../../packages/db/test/confirmation-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import {
  SESSION_COOKIE,
  csrfToken,
  newSessionSecret,
  sealSession,
} from "../src/auth/session-cookie.js";
import { createApp } from "../src/index.js";
import { PEPPER } from "./actions-harness.js";

const SECRET = "s".repeat(40);

describePg("the cap on confirmations over HTTP (C-3, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: ReturnType<typeof createApp>;
  let w: Awaited<ReturnType<typeof confirmationWorld>>;
  beforeAll(async () => {
    pgx = await freshPostgres();
    w = await confirmationWorld(pgx, "CcH");
    app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SECRET },
      verifyHashKey: new Uint8Array(32).fill(7),
    });
  });
  afterAll(async () => {
    await pgx.close();
  });
  const agency = async (c: Client) => {
    const user = await w.agent(c);
    const id = randomUUID();
    const { secret, secretHash } = newSessionSecret();
    await pgx.admin.execute(sql`
      insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
      select ${id}::uuid, ${c.org}::uuid, ${user}::uuid, ${await w.personOf(user)}::uuid, ${secretHash},
             ${"0".repeat(64)}, x.c, x.c + interval '8 hours' from (select clock_timestamp() as c) x`);
    return {
      Cookie: `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}`,
      "X-CSRF-Token": csrfToken(SECRET, id),
      "Content-Type": "application/json",
    };
  };

  it.each(["actions", "verifications"] as const)(
    "%s: refuses the eleventh with 429 for this receipt, and not the other agency",
    async (kind) => {
      const [a, b] = await w.clients();
      const receipt = (c: Client) => (kind === "actions" ? w.action(c) : w.verification(c));
      const [mine, theirs] = [await receipt(a), await receipt(b)];
      const [who, other] = [await agency(a), await agency(b)];
      const post = (
        id: string,
        headers: Record<string, string>,
        body: unknown = { as: "agency" },
      ) =>
        app.request(`/v1/${kind}/${id}/confirmations`, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        });
      for (let n = 0; n < 10; n += 1) {
        const one = await post(mine, who);
        expect(one.status).toBe(201);
        const { id } = ConfirmationV1.parse(await one.json());
        expect((await post(mine, who, { withdraws: id })).status).toBe(201);
      }
      const over = await post(mine, who);
      expect(over.status).toBe(429);
      expect(over.headers.get("retry-after")).toBe("86400");
      expect(((await over.json()) as { code: string }).code).toBe("rate_limited");
      expect((await post(theirs, other)).status).toBe(201);
    },
  );
});
