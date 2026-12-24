// REAL POSTGRES, ADR-037 §2 (docs/api-spec-v1.md §6.6a): `GET /v1/connectors/accounts/{id}/public-links`
// counts the org's public pages that rest on an account, and `DELETE …/{id}?withdraw_public_links=true`
// revokes the account and withdraws those pages in the same transaction. Session only, `admin`;
// another org's account and an unknown id are the same generic 404. Two tenants (A, B), each with
// its own account, pages and signed-in people.
import { randomUUID } from "node:crypto";
import { RevokedConnectorAccount } from "@levyrail/contracts/api";
import {
  actionEvents,
  actions,
  createApiKey,
  findPublicReceiptAction,
  jobs,
  setReceiptPublication,
  verificationResults,
  withOrg,
} from "@levyrail/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type DelegatedTenant,
  delegatedTenant,
  reportDelegated,
  startDelegated,
} from "../../../packages/db/test/delegated-fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import {
  SESSION_COOKIE,
  csrfToken,
  newSessionSecret,
  sealSession,
} from "../src/auth/session-cookie.js";
import { createApp } from "../src/index.js";
import { PEPPER } from "./actions-harness.js";

const SECRET = "s".repeat(40);
const PATH = "/v1/connectors/accounts";

interface Person {
  cookie: string;
  csrf: string;
}

describePg("public links of a connector account (ADR-037 §2, real Postgres)", () => {
  let pgx: FreshPostgres;
  let n = 0;
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SECRET },
      connectors: { key: null, get: () => Promise.reject(new Error("no provider is asked")) },
    });
  });
  afterAll(async () => {
    await pgx.close();
  });

  const signIn = async (t: DelegatedTenant, role: string): Promise<Person> => {
    const [user, personId, id] = [randomUUID(), randomUUID(), randomUUID()];
    const { secret, secretHash } = newSessionSecret();
    await pgx.admin.execute(
      sql`insert into people (id, email) values (${personId}::uuid, ${`p-${id.slice(0, 8)}@example.com`})`,
    );
    await pgx.admin.execute(
      sql`insert into users (id, org_id, display_name, person_id, role) values (${user}::uuid, ${t.org}::uuid, ${role}, ${personId}::uuid, ${role})`,
    );
    await pgx.admin.execute(sql`
      insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
      select ${id}::uuid, ${t.org}::uuid, ${user}::uuid, ${personId}::uuid, ${secretHash}, ${"0".repeat(64)},
             x.c, x.c + interval '8 hours' from (select clock_timestamp() as c) x`);
    return {
      cookie: `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}`,
      csrf: csrfToken(SECRET, id),
    };
  };
  const send = (p: Person, method: string, path: string) =>
    app.request(path, { method, headers: { Cookie: p.cookie, "X-CSRF-Token": p.csrf } });
  const pair = async () => {
    const k = String(++n);
    return [
      await delegatedTenant(pgx, `PlA${k}`, 1_000_000n),
      await delegatedTenant(pgx, `PlB${k}`, 1_000_000n),
    ] as const;
  };

  /** A live Notion account of the org (as stored: no secret is needed to count or withdraw). */
  const account = async (t: DelegatedTenant) => {
    const id = randomUUID();
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`insert into connector_accounts (id, org_id, provider, label, host, credential_ref, created_by_user_id, created_at)
            values (${id}::uuid, ${t.org}::uuid, 'notion', 'Account', null, ${`connector/${id}`}, ${t.user}::uuid,
                    clock_timestamp() - interval '24 hours')`,
      );
    });
    return id;
  };
  /** A succeeded delegated action with one passed connector_read on `accountId`, made public. */
  const page = async (t: DelegatedTenant, accountId: string) => {
    const s = await startDelegated(pgx.app, t, t.keys[0], {
      plan: ["connector_read"],
      type: "notion.update_page",
    });
    await reportDelegated(pgx.app, s, "succeeded");
    const actionId = s.action;
    await withOrg(pgx.admin, t.org, async (tx) => {
      const [job] = await tx
        .insert(jobs)
        .values({
          orgId: t.org,
          kind: "verify",
          actionId,
          runAfter: new Date(Date.now() - 48 * 3_600_000),
        })
        .returning();
      const [a] = await tx.select().from(actions).where(eq(actions.id, actionId));
      const [r] = await tx
        .insert(verificationResults)
        .values({
          orgId: t.org,
          actionId,
          jobId: job?.id ?? "",
          check: "connector_read",
          result: "pass",
          evidence: { provider: "notion", object_id: `obj-${String(++n)}` },
          checkedAt: new Date(),
          connectorAccountId: accountId,
        })
        .returning();
      await tx.insert(actionEvents).values({
        orgId: t.org,
        actionId,
        axis: "verification",
        fromStatus: a?.verificationStatus ?? "",
        toStatus: "VERIFIED",
        actorKind: "system",
        source: "verifier",
        data: { results: [r?.id] },
        occurredAt: new Date(),
      });
      await tx.execute(sql`select finish_job(${job?.id ?? ""}::uuid, 'cancelled', null)`);
    });
    const out = await withOrg(pgx.app, t.org, (tx) =>
      setReceiptPublication(tx, { actionId, userId: t.user, public: true }),
    );
    return out.publicId ?? "";
  };
  const served = async (publicId: string) =>
    (await findPublicReceiptAction(pgx.app, publicId)) !== null;
  const revokedAt = async (id: string) =>
    (
      await queryRows<{ r: boolean }>(
        pgx.admin,
        sql`select revoked_at is not null as r from connector_accounts where id = ${id}::uuid`,
      )
    )[0]?.r;
  const world = async () => {
    const [a, b] = await pair();
    const [accA, accB] = [await account(a), await account(b)];
    const pagesA = [await page(a, accA), await page(a, accA)];
    const pagesB = [await page(b, accB)];
    return {
      a,
      b,
      accA,
      accB,
      pagesA,
      pagesB,
      adminA: await signIn(a, "admin"),
      adminB: await signIn(b, "admin"),
    };
  };

  it("an admin reads how many of its own pages rest on the account; the answer is not cached", async () => {
    const w = await world();
    const ra = await send(w.adminA, "GET", `${PATH}/${w.accA}/public-links`);
    expect(ra.status).toBe(200);
    expect(ra.headers.get("Cache-Control")).toBe("no-store");
    expect(await ra.json()).toEqual({ account_id: w.accA, count: 2 });
    const rb = await send(w.adminB, "GET", `${PATH}/${w.accB}/public-links`);
    expect(await rb.json()).toEqual({ account_id: w.accB, count: 1 });
  });

  it("another org's account and an unknown id are the same generic 404, byte for byte", async () => {
    const w = await world();
    const foreign = await send(w.adminA, "GET", `${PATH}/${w.accB}/public-links`);
    const unknown = await send(w.adminA, "GET", `${PATH}/${randomUUID()}/public-links`);
    const bad = await send(w.adminA, "GET", `${PATH}/not-a-uuid/public-links`);
    expect([foreign.status, unknown.status, bad.status]).toEqual([404, 404, 404]);
    const [tf, tu, tb] = [await foreign.text(), await unknown.text(), await bad.text()];
    expect([tf, tb]).toEqual([tu, tu]);
  });

  it.each(["viewer", "approver"] as const)(
    "%s: 403 insufficient_role (admin) on the count and on the withdrawing revoke, before the id",
    async (role) => {
      const w = await world();
      const p = await signIn(w.a, role);
      for (const [method, path] of [
        ["GET", `${PATH}/${w.accA}/public-links`],
        ["GET", `${PATH}/${w.accB}/public-links`],
        ["DELETE", `${PATH}/${w.accA}?withdraw_public_links=true`],
      ] as const) {
        const r = await send(p, method, path);
        expect([r.status, await r.json()]).toEqual([
          403,
          expect.objectContaining({ code: "insufficient_role", required_role: "admin" }),
        ]);
      }
      expect(await revokedAt(w.accA)).toBe(false);
      expect(await Promise.all(w.pagesA.map(served))).toEqual([true, true]);
    },
  );

  it("the count takes no query field", async () => {
    const w = await world();
    const r = await send(w.adminA, "GET", `${PATH}/${w.accA}/public-links?x=1`);
    expect(r.status).toBe(400);
  });

  it("revoking with withdraw_public_links=true withdraws this org's pages on that account only, and says how many", async () => {
    const w = await world();
    const r = await send(w.adminA, "DELETE", `${PATH}/${w.accA}?withdraw_public_links=true`);
    expect(r.status).toBe(200);
    const body = RevokedConnectorAccount.parse(await r.json());
    expect([body.id, body.withdrawn_public_links, body.revoked_at === null]).toEqual([
      w.accA,
      2,
      false,
    ]);
    expect(await Promise.all(w.pagesA.map(served))).toEqual([false, false]);
    expect(await Promise.all(w.pagesB.map(served))).toEqual([true]);
    expect(await revokedAt(w.accB)).toBe(false);
    const after = await send(w.adminA, "GET", `${PATH}/${w.accA}/public-links`);
    expect(await after.json()).toEqual({ account_id: w.accA, count: 0 });
  });

  it("revoking without the query, or with false, leaves every page and answers 0 withdrawn", async () => {
    const w = await world();
    const r = await send(w.adminA, "DELETE", `${PATH}/${w.accA}`);
    expect(RevokedConnectorAccount.parse(await r.json()).withdrawn_public_links).toBe(0);
    expect(await Promise.all(w.pagesA.map(served))).toEqual([true, true]);
    const w2 = await world();
    const r2 = await send(w2.adminA, "DELETE", `${PATH}/${w2.accA}?withdraw_public_links=false`);
    expect(RevokedConnectorAccount.parse(await r2.json()).withdrawn_public_links).toBe(0);
    expect(await Promise.all(w2.pagesA.map(served))).toEqual([true, true]);
  });

  it.each([
    "withdraw_public_links=yes",
    "withdraw_public_links=",
    "withdraw_public_links=true&withdraw_public_links=false",
    "withdraw_public_links=true&x=1",
    "x=1",
  ])("the query %j is 400 validation_failed and nothing is revoked or withdrawn", async (query) => {
    const w = await world();
    const r = await send(w.adminA, "DELETE", `${PATH}/${w.accA}?${query}`);
    expect([r.status, ((await r.json()) as { code: string }).code]).toEqual([
      400,
      "validation_failed",
    ]);
    expect(await revokedAt(w.accA)).toBe(false);
    expect(await Promise.all(w.pagesA.map(served))).toEqual([true, true]);
  });

  it("withdrawing through another org's account id is the generic 404 and touches nothing", async () => {
    const w = await world();
    const r = await send(w.adminA, "DELETE", `${PATH}/${w.accB}?withdraw_public_links=true`);
    expect(r.status).toBe(404);
    expect(await revokedAt(w.accB)).toBe(false);
    expect(await Promise.all(w.pagesB.map(served))).toEqual([true]);
  });

  // Review of #2166 (S3): the order of the checks is part of the contract, so each step is pinned.
  it.each(["GET", "DELETE"] as const)(
    "%s: a viewer with an unknown query field gets 403, not 400: the role comes before the query",
    async (method) => {
      const w = await world();
      const p = await signIn(w.a, "viewer");
      const path = method === "GET" ? "public-links" : "";
      const r = await send(p, method, `${PATH}/${w.accA}${path ? `/${path}` : ""}?x=1`);
      expect([r.status, ((await r.json()) as { code: string }).code]).toEqual([
        403,
        "insufficient_role",
      ]);
    },
  );

  it.each(["GET", "DELETE"] as const)(
    "%s: an admin with an unknown query field gets 400 for a foreign, an unknown and a malformed id: the query comes before the id",
    async (method) => {
      const w = await world();
      for (const id of [w.accB, randomUUID(), "not-a-uuid"]) {
        const r = await send(
          w.adminA,
          method,
          `${PATH}/${id}${method === "GET" ? "/public-links" : ""}?x=1`,
        );
        expect([r.status, ((await r.json()) as { code: string }).code]).toEqual([
          400,
          "validation_failed",
        ]);
      }
    },
  );

  it("the count needs a session: none is 401, and an agent key is refused", async () => {
    const w = await world();
    const none = await app.request(`${PATH}/${w.accA}/public-links`);
    expect(none.status).toBe(401);
    const key = await createApiKey(pgx.admin, w.a.org, ["actions:read"], {
      pepper: PEPPER,
      agentId: w.a.agent,
    });
    const agent = await app.request(`${PATH}/${w.accA}/public-links`, {
      headers: { Authorization: `Bearer ${key.key}` },
    });
    expect(agent.status).toBeGreaterThanOrEqual(401);
    expect(agent.status).toBeLessThan(404);
    expect(await agent.text()).not.toContain('"count"');
  });
});
