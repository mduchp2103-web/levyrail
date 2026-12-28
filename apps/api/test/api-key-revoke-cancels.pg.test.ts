// REAL POSTGRES, ADR-005 §19 (R7-C7-1, L1-3): revoking an agent key also cancels the actions it
// proposed that have not started, as the signed-in person, after the revocation has committed, with
// no change of the answer. Two organizations, each with two agent keys (and each key with actions);
// nothing of the other key or of the other organization is touched. The bound, the budget, the
// lower role and the log line have a case each.
import { randomUUID } from "node:crypto";
import { createRegistry, httpRequestAdapter } from "@levyrail/actions-core";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { delegatedTenant, type DelegatedTenant } from "../../../packages/db/test/delegated-fixtures.js"; // prettier-ignore
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "../../../packages/db/test/pg.js"; // prettier-ignore
import { cancelOpenActionsAfterRevoke } from "../src/auth/api-keys.js";
import {
  SESSION_COOKIE,
  csrfToken,
  newSessionSecret,
  sealSession,
} from "../src/auth/session-cookie.js";
import { createApp } from "../src/index.js";
import { PEPPER } from "./actions-harness.js";
import { type Db, decideApproval, proposeGenericAction, withOrg } from "@levyrail/db";

const SECRET = "s".repeat(40);
const HOUR = 3_600_000;
type K = "A" | "B";

describePg("revoking a key cancels what it has open (ADR-005 §19, real Postgres)", () => {
  let pgx: FreshPostgres;
  const ten = {} as Record<K, DelegatedTenant>;
  const registry = createRegistry([httpRequestAdapter]);
  const lines: string[] = [];
  let app: ReturnType<typeof createApp>;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    for (const k of ["A", "B"] as const)
      ten[k] = await delegatedTenant(pgx, `RV${k}`, 1_000_000_000n, { personOwner: true });
    app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SECRET },
      logger: {
        error: () => undefined,
        info: (m) => {
          lines.push(m);
        },
      },
    });
  });
  afterAll(async () => {
    await pgx.close();
  });

  const propose = (k: K, key: 0 | 1) => {
    const now = new Date();
    return withOrg(pgx.app, ten[k].org, (tx) =>
      proposeGenericAction(
        tx,
        { orgId: ten[k].org, agentId: ten[k].agent },
        {
          idempotencyKey: `rv-${String(++n)}`,
          type: "http.request",
          payload: {
            method: "POST",
            url: `https://api.example.com/v1/orders/${String(n)}`,
            summary: "Create an order",
          },
          estimate: { amount_micros: "100000", currency: "USD" },
          expiresAt: new Date(Math.floor(now.getTime() / 1000) * 1000 + HOUR),
          maxExpiresAt: new Date(now.getTime() + 7 * 24 * HOUR),
          registry,
          refuseUnderKillSwitch: true,
          apiKeyId: ten[k].keys[key],
        },
        now,
      ),
    );
  };
  const status = async (id: string) =>
    (
      await queryRows<{ s: string }>(
        pgx.admin,
        sql`select authorization_status as s from actions where id = ${id}::uuid`,
      )
    )[0]?.s;
  /** A session of the tenant's person user (role `owner` unless changed). */
  const signInOrg = async (t: DelegatedTenant) => {
    const [row] = await queryRows<{ person: string }>(
      pgx.admin,
      sql`select person_id::text as person from users where id = ${t.user}::uuid`,
    );
    const id = randomUUID();
    const { secret, secretHash } = newSessionSecret();
    await pgx.admin.execute(sql`
      insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
      select ${id}::uuid, ${t.org}::uuid, ${t.user}::uuid, ${row?.person ?? ""}::uuid, ${secretHash}, ${"0".repeat(64)},
             x.c, x.c + interval '8 hours' from (select clock_timestamp() as c) x`);
    return { cookie: `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}`, csrf: csrfToken(SECRET, id) }; // prettier-ignore
  };
  const signIn = (k: K) => signInOrg(ten[k]);
  const revoke = async (k: K, keyId: string) => {
    const p = await signIn(k);
    return app.request(`/v1/api-keys/${keyId}/revoke`, {
      method: "POST",
      headers: { Cookie: p.cookie, "Content-Type": "application/json", "X-CSRF-Token": p.csrf },
      body: "{}",
    });
  };

  it("an owner's revoke cancels the key's open actions and nothing of the other key or the other organization; the answer is the key's view", async () => {
    const mine = [await propose("A", 0), await propose("A", 0)];
    const sameOrgOtherKey = await propose("A", 1);
    const otherOrg = await propose("B", 0);
    lines.length = 0;
    const res = await revoke("A", ten.A.keys[0]);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    // the answer is the key's view, as before: no field of this section is added
    expect(Object.keys(body).sort()).toEqual([
      "agent_name",
      "created_at",
      "id",
      "kind",
      "prefix",
      "revoked_at",
      "sandbox",
      "scopes",
    ]);
    expect(body.id).toBe(ten.A.keys[0]);
    expect(body.revoked_at).not.toBeNull();
    for (const a of mine) expect(await status(a.actionId)).toBe("CANCELLED");
    expect(await status(sameOrgOtherKey.actionId)).toBe("PENDING");
    expect(await status(otherOrg.actionId)).toBe("PENDING");
    // the one log line: counts only, no id
    expect(lines).toHaveLength(1);
    expect(lines[0]).toBe(
      "api key revoked: cancelled 2, skipped 0, more false, role not allowed false, failed false",
    );
    expect(lines[0]).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}/);
  });

  it("a second revoke of the same key catches an action proposed after the first and answers the same", async () => {
    const first = await propose("B", 1);
    expect((await revoke("B", ten.B.keys[1])).status).toBe(200);
    expect(await status(first.actionId)).toBe("CANCELLED");
    const late = await propose("B", 1); // authenticated just before the revocation, committed after
    expect(await status(late.actionId)).toBe("PENDING");
    const again = await revoke("B", ten.B.keys[1]);
    expect(again.status).toBe(200);
    expect(await status(late.actionId)).toBe("CANCELLED");
  });

  it("another organization's key is a 404 and cancels nothing", async () => {
    const a = await propose("A", 1);
    const res = await revoke("B", ten.A.keys[1]);
    expect(res.status).toBe(404);
    expect(await status(a.actionId)).toBe("PENDING");
  });

  it("a viewer cancels nothing: the guard of the cancel step, and the log line says so", async () => {
    const a = await propose("A", 1);
    lines.length = 0;
    await cancelOpenActionsAfterRevoke(
      { db: pgx.app, logger: { info: (m) => void lines.push(m) } },
      { orgId: ten.A.org, userId: ten.A.user, role: "viewer" },
      ten.A.keys[1],
      performance.now(),
    );
    expect(await status(a.actionId)).toBe("PENDING");
    expect(lines).toEqual([
      "api key revoked: cancelled 0, skipped 0, more false, role not allowed true, failed false",
    ]);
  });

  it("more than one batch: the bound stops the call, a second call continues", async () => {
    const t = await delegatedTenant(pgx, "RVbatch", 1_000_000_000n, { personOwner: true });
    const now = new Date();
    const ids: string[] = [];
    for (let i = 0; i < 52; i++) {
      const r = await withOrg(pgx.app, t.org, (tx) =>
        proposeGenericAction(
          tx,
          { orgId: t.org, agentId: t.agent },
          {
            idempotencyKey: `rvb-${String(i)}`,
            type: "http.request",
            payload: {
              method: "POST",
              url: `https://api.example.com/v1/b/${String(i)}`,
              summary: "b",
            },
            estimate: { amount_micros: "1", currency: "USD" },
            expiresAt: new Date(Math.floor(now.getTime() / 1000) * 1000 + HOUR),
            maxExpiresAt: new Date(now.getTime() + 7 * 24 * HOUR),
            registry,
            refuseUnderKillSwitch: true,
            apiKeyId: t.keys[0],
          },
          now,
        ),
      );
      ids.push(r.actionId);
    }
    const open = async () =>
      (
        await queryRows<{ n: number }>(
          pgx.admin,
          sql`select count(*)::int as n from actions where api_key_id = ${t.keys[0]}::uuid and authorization_status = 'PENDING'`,
        )
      )[0]?.n;
    expect(await open()).toBe(52);
    lines.length = 0;
    const who = { orgId: t.org, userId: t.user, role: "owner" };
    const deps = { db: pgx.app, logger: { info: (m: string) => void lines.push(m) } };
    await cancelOpenActionsAfterRevoke(deps, who, t.keys[0], performance.now(), 1); // one batch of 50
    expect(await open()).toBe(2);
    await cancelOpenActionsAfterRevoke(deps, who, t.keys[0], performance.now(), 1);
    expect(await open()).toBe(0);
    expect(lines[0]).toBe("api key revoked: cancelled 50, skipped 0, more true, role not allowed false, failed false"); // prettier-ignore
    expect(lines[1]).toBe("api key revoked: cancelled 2, skipped 0, more false, role not allowed false, failed false"); // prettier-ignore
  });

  it("the budget: with no time left nothing is cancelled and nothing throws", async () => {
    const a = await propose("A", 1);
    lines.length = 0;
    await cancelOpenActionsAfterRevoke(
      { db: pgx.app, timeoutMs: 2, logger: { info: (m) => void lines.push(m) } },
      { orgId: ten.A.org, userId: ten.A.user, role: "owner" },
      ten.A.keys[1],
      performance.now() - 1000,
    );
    expect(await status(a.actionId)).toBe("PENDING");
    expect(lines).toEqual([
      "api key revoked: cancelled 0, skipped 0, more true, role not allowed false, failed false",
    ]);
  });

  const approve = async (k: K, actionId: string) => {
    const [h] = await queryRows<{ h: string }>(
      pgx.admin,
      sql`select snapshot_hash as h from actions where id = ${actionId}::uuid`,
    );
    return withOrg(pgx.app, ten[k].org, (tx) =>
      decideApproval(
        tx,
        { orgId: ten[k].org, userId: ten[k].user },
        actionId,
        { decision: "approve", snapshotHash: h?.h ?? "" },
        new Date(),
      ),
    );
  };
  const setRole = (k: K, role: string) =>
    pgx.admin.execute(sql`update users set role = ${role} where id = ${ten[k].user}::uuid`);

  it("an admin's revoke cancels an authorized action too, with the person as actor and the reason, its hold released", async () => {
    await setRole("A", "admin");
    const a = await propose("A", 0);
    await approve("A", a.actionId);
    const heldNow = async () =>
      (
        await queryRows<{ n: number }>(
          pgx.admin,
          sql`select count(*)::int as n from cost_reservations where org_id = ${ten.A.org}::uuid and status = 'RESERVED'`,
        )
      )[0]?.n ?? 0;
    const heldBefore = (await heldNow()) - 1; // this action's hold goes, the others stay
    const [before] = await queryRows<{ s: string }>(
      pgx.admin,
      sql`select authorization_status || '/' || execution_status as s from actions where id = ${a.actionId}::uuid`,
    );
    expect(before?.s).toBe("AUTHORIZED/NOT_STARTED");
    // keys[0] of A was revoked in the first case: a fresh key of the same agent for this one
    const [k2] = await queryRows<{ id: string }>(
      pgx.admin,
      sql`select id::text as id from api_keys where id = ${ten.A.keys[0]}::uuid`,
    );
    expect(k2?.id).toBe(ten.A.keys[0]);
    expect((await revoke("A", ten.A.keys[0])).status).toBe(200); // already revoked: the second call
    expect(await status(a.actionId)).toBe("CANCELLED");
    const events = await queryRows<{ actor: string; reason: string | null }>(
      pgx.admin,
      sql`select actor_id::text as actor, reason from action_events
           where action_id = ${a.actionId}::uuid and to_status = 'CANCELLED'`,
    );
    expect(events.length).toBeGreaterThan(0);
    expect(events.map((e) => e.actor)).toContain(ten.A.user);
    expect(events.map((e) => e.reason)).toContain("the key that proposed it was revoked");
    const [held] = await queryRows<{ n: number }>(
      pgx.admin,
      sql`select count(*)::int as n from cost_reservations where org_id = ${ten.A.org}::uuid and status = 'RESERVED'`,
    );
    expect(held?.n).toBe(heldBefore);
    await setRole("A", "owner");
  });

  it("a viewer's revoke of an agent key is a 403, as before, and cancels nothing; an unknown id is a 404", async () => {
    await setRole("A", "viewer");
    const a = await propose("A", 1);
    const res = await revoke("A", ten.A.keys[1]);
    expect(res.status).toBe(403);
    expect(await status(a.actionId)).toBe("PENDING");
    expect((await revoke("A", randomUUID())).status).toBe(404);
    expect(await status(a.actionId)).toBe("PENDING");
    await setRole("A", "owner");
  });

  it("a failing batch ends the loop with the answer untouched; a batch that never answers does not hold the call back", async () => {
    const failing = { transaction: () => Promise.reject(new Error("boom")) } as unknown as Db;
    lines.length = 0;
    const who = { orgId: ten.A.org, userId: ten.A.user, role: "owner" };
    await cancelOpenActionsAfterRevoke(
      { db: failing, logger: { info: (m) => void lines.push(m) } },
      who,
      ten.A.keys[1],
      performance.now(),
    );
    expect(lines).toEqual([
      "api key revoked: cancelled 0, skipped 0, more true, role not allowed false, failed true",
    ]);
    const hanging = { transaction: () => new Promise(() => undefined) } as unknown as Db;
    const t0 = Date.now();
    lines.length = 0;
    await cancelOpenActionsAfterRevoke(
      { db: hanging, timeoutMs: 400, logger: { info: (m) => void lines.push(m) } },
      who,
      ten.A.keys[1],
      performance.now(),
    );
    expect(Date.now() - t0).toBeLessThan(1500); // the deadline is 200 ms; never the 10 s of a hang
    expect(lines).toEqual([
      "api key revoked: cancelled 0, skipped 0, more true, role not allowed false, failed false",
    ]);
  });

  it("(i) a person's own request that carries the key (an undo) is not cancelled by the revoke", async () => {
    const mineRequest = await propose("A", 1);
    const theirs = await propose("A", 1);
    // an undo copies the key of the action it undoes and has a person as its proposer (ADR-020)
    // made by the superuser with triggers off, in the shape of a person's undo (as C1's db test): the person as proposer, the key kept
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`update actions set proposed_by_user_id = ${ten.A.user}::uuid, undoes_action_id = ${theirs.actionId}::uuid,
                idempotency_key = 'user:' || ${ten.A.user}::text || ':' || idempotency_key
              where id = ${mineRequest.actionId}::uuid`,
      );
    });
    expect((await revoke("A", ten.A.keys[1])).status).toBe(200);
    expect(await status(theirs.actionId)).toBe("CANCELLED");
    expect(await status(mineRequest.actionId)).toBe("PENDING");
  });

  it("(e) an action locked by another connection is skipped after the short lock wait; the rest are cancelled and the answer is 200", async () => {
    const t = await delegatedTenant(pgx, "RVlock", 1_000_000_000n, { personOwner: true });
    const mk = async (i: number) =>
      (
        await withOrg(pgx.app, t.org, (tx) =>
          proposeGenericAction(
            tx,
            { orgId: t.org, agentId: t.agent },
            {
              idempotencyKey: `rvl-${String(i)}`,
              type: "http.request",
              payload: {
                method: "POST",
                url: `https://api.example.com/v1/l/${String(i)}`,
                summary: "l",
              },
              estimate: { amount_micros: "1", currency: "USD" },
              expiresAt: new Date(Math.floor(Date.now() / 1000) * 1000 + HOUR),
              maxExpiresAt: new Date(Date.now() + 7 * 24 * HOUR),
              registry,
              refuseUnderKillSwitch: true,
              apiKeyId: t.keys[0],
            },
            new Date(),
          ),
        )
      ).actionId;
    const ids = [await mk(1), await mk(2), await mk(3)];
    const [locked, ...rest] = ids as [string, ...string[]];
    const p = await signInOrg(t);
    let answer: Response | undefined;
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`select 1 from actions where id = ${locked}::uuid for update`);
      answer = await app.request(`/v1/api-keys/${t.keys[0]}/revoke`, {
        method: "POST",
        headers: { Cookie: p.cookie, "Content-Type": "application/json", "X-CSRF-Token": p.csrf },
        body: "{}",
      });
    });
    expect(answer?.status).toBe(200);
    expect(await status(locked)).toBe("PENDING");
    for (const id of rest) expect(await status(id)).toBe("CANCELLED");
  });
});
