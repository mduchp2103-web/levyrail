// REAL POSTGRES, ADR-034 §4.1 (docs/api-spec-v1.md §6.6i): the evidence pack of a verification and
// the agency above the client org (audit A13-1). The `verifications` RLS shows a parent its clients'
// rows, so the only guard against an agency credential is the org of the session in `verificationOf`.
// Two agencies, each with a client org and a verification of its own: an agency's key and its admin
// session ask for its own client's verification and get the same 404 as an unknown id and nothing is
// queued; the client's own approver reads the same pack (the control: the 404 is not a broken setup).
import { randomUUID } from "node:crypto";
import { createApiKey } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Client, confirmationWorld } from "../../../packages/db/test/confirmation-fixtures.js";
import { verificationWorld } from "../../../packages/db/test/verification-fixtures.js";
import {
  describePg,
  freshPostgres,
  type FreshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import { SESSION_COOKIE, newSessionSecret, sealSession } from "../src/auth/session-cookie.js";
import { createApp } from "../src/index.js";
import { PEPPER } from "./actions-harness.js";
import { clearPackJobs, decidedVerification } from "./verification-decided.js";

const SECRET = "s".repeat(40);
const ISS = "https://levyrail.test";

describePg(
  "the evidence pack of a verification and the agency above it (A13-1, real Postgres)",
  () => {
    let pgx: FreshPostgres;
    let app: ReturnType<typeof createApp>;
    let w: Awaited<ReturnType<typeof confirmationWorld>>;
    let vw: ReturnType<typeof verificationWorld>;

    beforeAll(async () => {
      pgx = await freshPostgres();
      w = await confirmationWorld(pgx, "Ag");
      vw = verificationWorld(pgx, "AgV");
      app = createApp({
        db: pgx.app,
        apiKey: { pepper: PEPPER },
        session: { sessionSecret: SECRET },
        receiptIssuer: ISS,
        verifyHashKey: new Uint8Array(32).fill(7),
      });
    });
    afterAll(async () => {
      await pgx.close();
    });

    /** A person of `org` with `role` and a live session. */
    const session = async (org: string, role: string): Promise<{ Cookie: string }> => {
      const [user, personId, id] = [randomUUID(), randomUUID(), randomUUID()];
      const { secret, secretHash } = newSessionSecret();
      await pgx.admin.execute(
        sql`insert into people (id, email) values (${personId}::uuid, ${`p-${id.slice(0, 8)}@example.com`})`,
      );
      await pgx.admin.execute(
        sql`insert into users (id, org_id, display_name, person_id, role) values (${user}::uuid, ${org}::uuid, ${role}, ${personId}::uuid, ${role})`,
      );
      await pgx.admin.execute(sql`
      insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
      select ${id}::uuid, ${org}::uuid, ${user}::uuid, ${personId}::uuid, ${secretHash}, ${"0".repeat(64)},
             x.c, x.c + interval '8 hours' from (select clock_timestamp() as c) x`);
      return { Cookie: `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}` };
    };
    const packJobs = async (org: string) =>
      Number(
        (
          await queryRows<{ n: string }>(
            pgx.admin,
            sql`select count(*)::text as n from evidence_pack_sign_jobs where org_id = ${org}::uuid`,
          )
        )[0]?.n,
      );
    /** A key of the agency's own agent (an agency key with no agent is refused before the lookup). */
    const agencyKey = async (c: Client) => {
      const agent = randomUUID();
      await pgx.admin.execute(
        sql`insert into action_agents (id, org_id, name) values (${agent}::uuid, ${c.agency}::uuid, ${`agency agent ${agent.slice(0, 8)}`})`,
      );
      return (
        await createApiKey(pgx.admin, c.agency, ["receipts:read"], {
          pepper: PEPPER,
          agentId: agent,
        })
      ).key;
    };

    it("an agency's key and its admin session get the generic 404 for its client's verification, and nothing is queued", async () => {
      const [A, B]: [Client, Client] = await w.clients();
      const [va, vb] = [
        await decidedVerification(pgx, vw, A),
        await decidedVerification(pgx, vw, B),
      ];
      await clearPackJobs(pgx, A.org);
      await clearPackJobs(pgx, B.org);
      const path = (id: string) => `/v1/verifications/${id}/evidence-pack`;
      const unknown = await app.request(path(randomUUID()), {
        headers: await session(A.agency, "admin"),
      });
      expect(unknown.status).toBe(404);
      const generic = {
        ...((await unknown.json()) as Record<string, unknown>),
        instance: undefined,
      };
      // Only `sessionOwn` proves the org guard of `verificationOf`: RLS shows an agency its own client's row.
      // The `key*` cases are also refused there by the agent filter (another agent's row), and `sessionOther`
      // also by RLS (another agency's client).
      const calls = {
        keyOwn: await app.request(path(va), {
          headers: { Authorization: `Bearer ${await agencyKey(A)}` },
        }),
        sessionOwn: await app.request(path(va), { headers: await session(A.agency, "admin") }),
        keyOther: await app.request(path(vb), {
          headers: { Authorization: `Bearer ${await agencyKey(A)}` },
        }),
        sessionOther: await app.request(path(vb), { headers: await session(A.agency, "owner") }),
      };
      for (const [name, r] of Object.entries(calls)) {
        expect(r.status, name).toBe(404);
        expect(
          { ...((await r.json()) as Record<string, unknown>), instance: undefined },
          name,
        ).toEqual(generic);
      }
      expect(await packJobs(A.org)).toBe(0);
      expect(await packJobs(B.org)).toBe(0);
      // The control: the client's own approver reads the same pack, so the 404s above are the guard.
      const own = await app.request(path(va), { headers: await session(A.org, "approver") });
      expect(own.status).toBe(200);
      expect(await packJobs(A.org)).toBeGreaterThan(0);
    });
  },
);
