// REAL POSTGRES, ADR-005 §2.11 / api-spec §6.6: `POST /v1/actions/{id}/publication` under role
// levyrail_app. Two tenants (A, B), each with its own site, agent, user, session, budget and keys.
// What may be public is decided and tested in the database (packages/db receipt-publications*);
// here: who may call, the answer, the mapping of the database's refusals, and that another org's
// action is the same 404 as an unknown one and writes nothing.
import { randomUUID } from "node:crypto";
import { PublicationResponse } from "@levyrail/contracts/api";
import {
  actionEvents,
  actions,
  apiKeys,
  createApiKey,
  jobs,
  verificationResults,
  withOrg,
} from "@levyrail/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { T0, hex } from "../../../packages/db/test/action-fixtures.js";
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
import { PEPPER, call } from "./actions-harness.js";

const SECRET = "s".repeat(40);
const ID = /^[A-Za-z0-9_-]{21}[AQgw]$/;
const path = (id: string) => `/v1/actions/${id}/publication`;

interface Person {
  cookie: string;
  csrf: string;
  user: string;
}

describePg("publication route (ADR-005 §2.11, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: ReturnType<typeof createApp>;
  let logged: unknown[] = [];
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SECRET },
      logger: { error: (...a: unknown[]) => void logged.push(a) },
    });
  });
  afterAll(async () => {
    await pgx.close();
  });
  beforeEach(() => {
    logged = [];
  });

  /** A signed-in person of the tenant's org: the session carries the org and the user. */
  const signIn = async (t: DelegatedTenant): Promise<Person> => {
    const [user, personId, id] = [randomUUID(), randomUUID(), randomUUID()];
    const { secret, secretHash } = newSessionSecret();
    await pgx.admin.execute(
      sql`insert into people (id, email) values (${personId}::uuid, ${`p-${id.slice(0, 8)}@example.com`})`,
    );
    await pgx.admin.execute(
      sql`insert into users (id, org_id, display_name, person_id) values (${user}::uuid, ${t.org}::uuid, 'ann', ${personId}::uuid)`,
    );
    await pgx.admin.execute(sql`
      insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
      select ${id}::uuid, ${t.org}::uuid, ${user}::uuid, ${personId}::uuid, ${secretHash}, ${"0".repeat(64)},
             x.c, x.c + interval '8 hours' from (select clock_timestamp() as c) x`);
    return {
      cookie: `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}`,
      csrf: csrfToken(SECRET, id),
      user,
    };
  };
  const pair = async () => {
    const k = String(++n);
    const a = await delegatedTenant(pgx, `PuA${k}`, 1_000_000n);
    const b = await delegatedTenant(pgx, `PuB${k}`, 1_000_000n);
    return { a, b, pa: await signIn(a), pb: await signIn(b) };
  };
  const send = (p: Person, id: string, body?: unknown, raw?: string) =>
    app.request(path(id), {
      method: "POST",
      headers: { Cookie: p.cookie, "X-CSRF-Token": p.csrf, "Content-Type": "application/json" },
      body: raw ?? JSON.stringify(body),
    });
  const problemOf = async (r: Response) => {
    const text = await r.text();
    return { status: r.status, code: (JSON.parse(text) as { code?: string }).code, text };
  };
  const rows = (action: string) =>
    queryRows<{ n: string }>(
      pgx.admin,
      sql`select count(*)::text as n from receipt_publications where action_id = ${action}::uuid`,
    ).then((r) => Number(r[0]?.n));

  /** A delegated action reported `succeeded`; with `verified`, also one public page check. */
  const made = async (t: DelegatedTenant, verified: boolean) => {
    const s = await startDelegated(pgx.app, t, t.keys[0], { plan: ["http_check"] });
    await reportDelegated(pgx.app, s, "succeeded");
    if (verified)
      await withOrg(pgx.admin, t.org, async (tx) => {
        const [job] = await tx
          .insert(jobs)
          .values({ orgId: t.org, kind: "verify", actionId: s.action, runAfter: T0 })
          .returning();
        const [row] = await tx
          .insert(verificationResults)
          .values({
            orgId: t.org,
            actionId: s.action,
            jobId: job?.id ?? "",
            check: "http_check",
            result: "pass",
            addressClass: "public",
            evidence: {},
            checkedAt: T0,
          })
          .returning();
        const [a] = await tx.select().from(actions).where(eq(actions.id, s.action));
        await tx.insert(actionEvents).values({
          orgId: t.org,
          actionId: s.action,
          axis: "verification",
          fromStatus: a?.verificationStatus ?? "",
          toStatus: "VERIFIED",
          actorKind: "system",
          source: "verifier",
          data: { results: [row?.id ?? ""] },
          occurredAt: T0,
        });
        await tx.execute(sql`select finish_job(${job?.id ?? ""}::uuid, 'cancelled', null)`);
      });
    return s.action;
  };

  it("makes a verified action public, answers the contract, and the same call again changes nothing", async () => {
    const { a, b, pa, pb } = await pair();
    for (const [t, p] of [
      [a, pa],
      [b, pb],
    ] as const) {
      const id = await made(t, true);
      const on = await send(p, id, { public: true });
      expect(on.status).toBe(200);
      expect(on.headers.get("Cache-Control")).toBe("no-store");
      const first = PublicationResponse.parse(await on.json());
      expect(first).toMatchObject({ action_id: id, public: true });
      expect(first.public_id).toMatch(ID);
      expect(await rows(id)).toBe(1);
      // A double click does not rotate the link.
      const again = PublicationResponse.parse(await (await send(p, id, { public: true })).json());
      expect(again).toEqual(first);
      expect(await rows(id)).toBe(1);
      // Withdrawn: no id; publishing again mints a new one.
      const off = PublicationResponse.parse(await (await send(p, id, { public: false })).json());
      expect(off).toMatchObject({ action_id: id, public: false, public_id: null });
      const second = PublicationResponse.parse(await (await send(p, id, { public: true })).json());
      expect(second.public_id).toMatch(ID);
      expect(second.public_id).not.toBe(first.public_id);
      expect(await rows(id)).toBe(3);
    }
  });

  it("another org's action is the same 404 as an unknown or malformed one, and nothing is written", async () => {
    const { a, b, pa, pb } = await pair();
    const mine = await made(a, true);
    const theirs = await made(b, true);
    const unknown = await problemOf(await send(pa, randomUUID(), { public: true }));
    const cross = await problemOf(await send(pa, theirs, { public: true }));
    const crossOff = await problemOf(await send(pa, theirs, { public: false }));
    const malformed = await problemOf(await send(pa, "not-a-uuid", { public: true }));
    expect([cross.status, crossOff.status, malformed.status, unknown.status]).toEqual([
      404, 404, 404, 404,
    ]);
    // Same body, byte for byte: nothing tells another org's action from a missing one.
    expect(cross.text).toBe(unknown.text);
    expect(crossOff.text).toBe(unknown.text);
    expect(malformed.text).toBe(unknown.text);
    expect(await rows(theirs)).toBe(0);
    // And the other way round: B cannot touch A's action either.
    expect((await send(pb, mine, { public: true })).status).toBe(404);
    expect(await rows(mine)).toBe(0);
    expect(logged).toEqual([]);
  });

  it("an action that is not publishable is 409 not_publishable and writes nothing", async () => {
    const { a, pa } = await pair();
    const unverified = await made(a, false);
    const r = await problemOf(await send(pa, unverified, { public: true }));
    expect([r.status, r.code]).toEqual([409, "not_publishable"]);
    expect(await rows(unverified)).toBe(0);
    // Withdrawing what was never public is not an error and writes nothing.
    const off = PublicationResponse.parse(
      await (await send(pa, unverified, { public: false })).json(),
    );
    expect(off).toMatchObject({ public: false, public_id: null });
    expect(await rows(unverified)).toBe(0);
  });

  it("a sandbox action is 409 sandbox_receipt_not_public, verified or not, and nothing is written", async () => {
    const { a, pa } = await pair();
    const tag = `pr${String(++n).padStart(6, "0")}`;
    const [k] = await pgx.admin
      .insert(apiKeys)
      .values({
        orgId: a.org,
        prefix: `lr_test_${tag}`,
        secretHash: hex(tag),
        scopes: ["actions:write"],
        agentId: a.agent,
        sandbox: true,
      })
      .returning({ id: apiKeys.id });
    const [bud] = await withOrg(pgx.app, a.org, (tx) =>
      queryRows<{ id: string }>(tx, sql`select ensure_sandbox_budget('USD', 10000::numeric) as id`),
    );
    const s = await startDelegated(pgx.app, { ...a, budget: bud?.id ?? "" }, k?.id ?? "", {
      cap: 100n,
      plan: ["http_check"],
      sandbox: true,
    });
    await reportDelegated(pgx.app, s, "succeeded");
    const r = await problemOf(await send(pa, s.action, { public: true }));
    expect([r.status, r.code]).toEqual([409, "sandbox_receipt_not_public"]);
    expect(await rows(s.action)).toBe(0);
  });

  it("is session only: an agent key is wrong_principal_kind, a person's key session_required, no CSRF is refused", async () => {
    const { a, pa } = await pair();
    const id = await made(a, true);
    const agent = (await createApiKey(pgx.admin, a.org, ["actions:write", "actions:read"], { pepper: PEPPER, agentId: a.agent })).key; // prettier-ignore
    const human = (await createApiKey(pgx.admin, a.org, ["actions:read", "policies:write"], { pepper: PEPPER, userId: a.user })).key; // prettier-ignore
    const byAgent = await problemOf(await call(app, "POST", path(id), agent, { public: true }));
    expect([byAgent.status, byAgent.code]).toEqual([403, "wrong_principal_kind"]);
    const byHuman = await problemOf(await call(app, "POST", path(id), human, { public: true }));
    expect([byHuman.status, byHuman.code]).toEqual([403, "session_required"]);
    expect((await call(app, "POST", path(id), "lr_test_nope_nope", { public: true })).status).toBe(
      401,
    );
    expect((await app.request(path(id), { method: "POST" })).status).toBe(401);
    const noCsrf = await problemOf(
      await app.request(path(id), {
        method: "POST",
        headers: { Cookie: pa.cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ public: true }),
      }),
    );
    expect([noCsrf.status, noCsrf.code]).toEqual([403, "csrf_failed"]);
    expect(await rows(id)).toBe(0);
  });

  it("the body is closed: anything but { public: boolean } is 400 validation_failed, and nothing is written", async () => {
    const { a, pa } = await pair();
    const id = await made(a, true);
    const bad: [unknown, string?][] = [
      [{}],
      [{ public: "true" }],
      [{ public: 1 }],
      [{ public: true, public_id: "x".repeat(22) }],
      [{ public: true, org_id: randomUUID() }],
      [[true]],
      [null],
      [undefined, "not json"],
      [undefined, `{"public":true,"pad":"${"x".repeat(2000)}"}`],
    ];
    for (const [body, raw] of bad) {
      const r = await problemOf(await send(pa, id, body, raw));
      expect([r.status, r.code]).toEqual([400, "validation_failed"]);
    }
    expect(await rows(id)).toBe(0);
  });
});
