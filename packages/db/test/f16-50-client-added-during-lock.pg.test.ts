// REAL POSTGRES, F16-50 (low): `set_account_lock` lists an account's client orgs when it starts and
// locks each. A client added in a transaction still open at that moment was not in its list, and
// `add_client_org` had read the account as unlocked: the new client stayed open under a locked
// account. Now the lock takes the account's gate before it lists the clients, and the add takes the
// same gate before its check: one waits for the other. Two accounts, each made by a real
// first sign-in as levyrail_auth.
import { createHash, randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, addClientOrg, createMagicLink, signInWithMagicLink } from "../src/index.js";
import * as schema from "../src/schema.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const fresh = () => hash(randomBytes(16).toString("hex"));
const IP = hash("ip-default");

describePg(
  "F16-50: a client added while its account is being locked is locked too (real Postgres)",
  () => {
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

    /** A first sign-in: a new account with its sample client, and a live session on it. */
    const account = async (tag: string) => {
      const email = `${tag.toLowerCase()}-${String(++n)}@example.com`;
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
      const [o] = await queryRows<{ parent: string }>(
        pgx.admin,
        sql`select parent_org_id as parent from organizations where id = ${got.orgId}::uuid`,
      );
      if (o === undefined) throw new Error("no account");
      return { account: o.parent, sessionId: got.sessionId, secretHash };
    };
    const locked = async (org: string) =>
      (await queryRows<{ l: boolean }>(pgx.admin, sql`select org_locked(${org}::uuid) as l`))[0]?.l;

    it("the add commits after the lock began: the lock waits for it and locks the new client; the other account is untouched", async () => {
      const a = await account("F1650A");
      const b = await account("F1650B");
      // A's add, as the route runs it, in a transaction left open.
      const c = new pg.Client(pgx.adminPool.options);
      await c.connect();
      try {
        await c.query("set role levyrail_auth");
        await c.query("begin");
        const added = await c.query<{ outcome: string; org_id: string }>(
          "select * from add_client_org($1::uuid, $2, 'Late client', 10, 'USD', 5000000, $3, $4)",
          [a.sessionId, a.secretHash, crypto.randomUUID(), hash("Late client")],
        );
        expect(added.rows[0]?.outcome).toBe("added");
        const late = added.rows[0]?.org_id ?? "";
        // The operator locks account A meanwhile.
        const lock = pgx.adminPool.query(
          "select lock_account($1::uuid, 'operator one', 'f16-50 lock')",
          [a.account],
        );
        // Commit only once the lock is seen waiting for this transaction: a pass proves it waited.
        const pid = (await c.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0]?.pid;
        for (let i = 0; ; i++) {
          const w = await queryRows<{ n: number }>(
            pgx.admin,
            sql`select count(*)::int as n from pg_stat_activity where ${pid}::int = any(pg_blocking_pids(pid))`,
          );
          if ((w[0]?.n ?? 0) > 0) break;
          if (i > 200) throw new Error("the lock never waited for the add");
          await new Promise((r) => setTimeout(r, 25));
        }
        await c.query("commit");
        await lock;
        expect(await locked(a.account)).toBe(true);
        expect(await locked(late)).toBe(true);
      } finally {
        await c.end();
      }
      // B is not locked, and its own add still works.
      expect(await locked(b.account)).toBe(false);
      const r = await addClientOrg(auth, {
        sessionId: b.sessionId,
        secretHash: b.secretHash,
        name: "Second of B",
        maxClients: 10,
        budgetCurrency: "USD",
        budgetLimitMicros: 5_000_000n,
        idempotencyKey: crypto.randomUUID(),
        fingerprint: hash("Second of B"),
      });
      expect(r.kind).toBe("added");
      if (r.kind === "added") expect(await locked(r.orgId)).toBe(false);
    });
  },
);
