// REAL POSTGRES: ADR-041 §3, test 30: a client switch into a client of an account that requires the
// second step is refused when the session never passed it, and nothing is written. Two accounts
// (A requires the step, B does not), each made by a real first sign-in, each with two clients.
import { createHash, randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  addClientOrg,
  createMagicLink,
  signInWithMagicLink,
  switchSessionClient,
} from "../src/index.js";
import * as schema from "../src/schema.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const fresh = () => hash(randomBytes(16).toString("hex"));
const IP = hash("ip-default");

interface Session {
  sessionId: string;
  secretHash: string;
}

describePg("two-step: the client switch into a requiring account (real Postgres)", () => {
  let pgx: FreshPostgres;
  let auth: Db;
  let authPool: pg.Pool;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    authPool = new pg.Pool({ ...pgx.adminPool.options, max: 10 });
    authPool.on("connect", (client) => {
      void client.query("set role levyrail_auth");
    });
    auth = drizzle(authPool, { schema });
  });
  afterAll(async () => {
    await authPool.end();
    await pgx.close();
  });

  const admin = <T extends Record<string, unknown>>(q: ReturnType<typeof sql>) =>
    queryRows<T>(pgx.admin, q);
  const account = async (tag: string) => {
    const email = `${tag}-${String(++n)}@example.com`;
    const tokenHash = fresh();
    expect(await createMagicLink(auth, { email, tokenHash, ipHmac: IP, ttlSeconds: 900, maxLive: 3 })).toBe(true); // prettier-ignore
    const secretHash = fresh();
    const got = await signInWithMagicLink(auth, {
      tokenHash,
      sessionSecretHash: secretHash,
      ipHmac: IP,
      sessionTtlSeconds: 8 * 3600,
      signupsPerIpDay: 1000,
      budgetLimitMicros: 5_000_000n,
      budgetCurrency: "USD",
    });
    if (got === null) throw new Error("no sign-in");
    const s: Session = { sessionId: got.sessionId, secretHash };
    const c2 = await addClientOrg(auth, {
      ...s,
      name: `Client 2 of ${tag}`,
      maxClients: 3,
      budgetCurrency: "USD",
      budgetLimitMicros: 5_000_000n,
      idempotencyKey: crypto.randomUUID(),
      fingerprint: hash(tag),
    });
    if (c2.kind !== "added") throw new Error("no second client");
    const [o] = await admin<{ parent: string }>(
      sql`select parent_org_id as parent from organizations where id = ${got.orgId}::uuid`,
    );
    return { s, c1: got.orgId, c2: c2.orgId, account: o?.parent ?? "" };
  };
  const swap = (s: Session, client: string) =>
    switchSessionClient(auth, { ...s, clientOrgId: client, newSecretHash: fresh(), ipHmac: IP });
  const sessions = async () =>
    (await admin<{ k: string }>(sql`select count(*)::text || '/' || count(revoked_at)::text as k from sessions`))[0]?.k; // prettier-ignore

  it("a session that never passed the step cannot switch into a requiring account; one that did can; another account is not touched", async () => {
    const a = await account("req");
    const b = await account("free");
    // The rule is set after the session was made (the table owner may; the route is two_step_set_required).
    await admin(
      sql`update organizations set require_two_step = true where id = ${a.account}::uuid`,
    );

    const before = await sessions();
    expect((await swap(a.s, a.c2)).kind).toBe("invalid_session");
    expect(await sessions()).toBe(before);
    const [raw] = await queryRows<{ o: string }>(
      auth,
      sql`select outcome as o from switch_session_client(${a.s.sessionId}::uuid, ${a.s.secretHash}, ${a.c2}::uuid, ${fresh()}, ${IP})`,
    );
    expect(raw?.o).toBe("sign_in_again");
    expect(await sessions()).toBe(before);

    // B requires nothing: its switch goes through.
    expect((await swap(b.s, b.c2)).kind).toBe("switched");

    // A session that passed the step switches, and the new one keeps it.
    await pgx.adminPool.query(
      `begin; set local session_replication_role = replica;
       update sessions set second_step_at = clock_timestamp(), second_step_via = 'app' where id = '${a.s.sessionId}';
       commit;`,
    );
    const ok = await swap(a.s, a.c2);
    expect(ok.kind).toBe("switched");
    if (ok.kind !== "switched") return;
    const [kept] = await admin<{ via: string | null }>(
      sql`select second_step_via as via from sessions where id = ${ok.sessionId}::uuid`,
    );
    expect(kept?.via).toBe("app");
  });
});
