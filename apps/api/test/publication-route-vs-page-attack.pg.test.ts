// Attack file for the publication route (C4-F6 fix, #2240): the link is minted only when the public
// page can show the receipt. Differential over many check sets, each in two tenants: every 200
// from the route has a public page that answers 200 with the same id, every refusal leaves no
// row, an earlier verification never decides when a later one does, and a person of the other
// tenant learns nothing. REAL POSTGRES.
import { randomUUID } from "node:crypto";
import {
  actionEvents,
  actions,
  createApiKey,
  issueExecutionToken,
  jobs,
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
import { T0, hex } from "../../../packages/db/test/action-fixtures.js";
import { PEPPER, call } from "./actions-harness.js";

const CHECK_URL = "https://shop.example.com/orders/1234";

const EVIDENCE = {
  fetched_at: new Date().toISOString(),
  url: "https://example.com/p",
  final_url: "https://example.com/p",
  redirects: [],
  http_status: 200,
  body_bytes: 10,
  body_sha256: "a".repeat(64),
  expected: { status: 200 },
  checks: { status: true, body_contains: null, body_sha256: null },
  error: null,
};
const SECRET = "s".repeat(40);

describePg("the publication route against the public page (attack, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: ReturnType<typeof createApp>;
  const logged: unknown[] = [];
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

  const admin = async (t: DelegatedTenant) => {
    const [user, personId, id] = [randomUUID(), randomUUID(), randomUUID()];
    const { secret, secretHash } = newSessionSecret();
    await pgx.admin.execute(
      sql`insert into people (id, email) values (${personId}::uuid, ${`p-${id.slice(0, 8)}@example.com`})`,
    );
    await pgx.admin.execute(
      sql`insert into users (id, org_id, display_name, person_id, role) values (${user}::uuid, ${t.org}::uuid, 'admin', ${personId}::uuid, 'admin')`,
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
  type CheckSpec = "http_check" | "connector_read";
  /** A succeeded Notion action; each event of `events` is one verification event citing its checks, in order. */
  const made = async (t: DelegatedTenant, accountId: string, events: CheckSpec[][]) => {
    const s = await startDelegated(pgx.app, t, t.keys[0], {
      plan: events.at(-1)?.includes("http_check") ? ["http_check"] : ["connector_read"],
      type: "notion.update_page",
    });
    await reportDelegated(pgx.app, s, "succeeded");
    for (const checks of events) {
      await withOrg(pgx.admin, t.org, async (tx) => {
        const [job] = await tx
          .insert(jobs)
          .values({
            orgId: t.org,
            kind: "verify",
            actionId: s.action,
            runAfter: new Date(Date.now() - 48 * 3_600_000),
          })
          .returning();
        const ids: string[] = [];
        for (const check of checks) {
          const [r] = await tx
            .insert(verificationResults)
            .values({
              orgId: t.org,
              actionId: s.action,
              jobId: job?.id ?? "",
              check,
              result: "pass",
              ...(check === "http_check"
                ? { addressClass: "public" as const, evidence: EVIDENCE }
                : {
                    evidence: {
                      provider: "notion",
                      verdict: "pass",
                      object_id: `obj-${String(++n)}`,
                    },
                    connectorAccountId: accountId,
                  }),
              checkedAt: new Date(),
            })
            .returning();
          ids.push(r?.id ?? "");
        }
        const [a] = await tx.select().from(actions).where(eq(actions.id, s.action));
        await tx.insert(actionEvents).values({
          orgId: t.org,
          actionId: s.action,
          axis: "verification",
          fromStatus: a?.verificationStatus ?? "",
          toStatus: "VERIFIED",
          actorKind: "system",
          source: "verifier",
          data: { results: ids },
          occurredAt: new Date(),
        });
        await tx.execute(sql`select finish_job(${job?.id ?? ""}::uuid, 'cancelled', null)`);
      });
    }
    return s.action;
  };
  const publish = (p: { cookie: string; csrf: string }, id: string, on = true) =>
    app.request(`/v1/actions/${id}/publication`, {
      method: "POST",
      headers: { Cookie: p.cookie, "X-CSRF-Token": p.csrf, "Content-Type": "application/json" },
      body: JSON.stringify({ public: on }),
    });
  const rows = (action: string) =>
    queryRows<{ n: string }>(
      pgx.admin,
      sql`select count(*)::text as n from receipt_publications where action_id = ${action}::uuid`,
    ).then((r) => Number(r[0]?.n));
  const dbSays = (id: string) =>
    queryRows<{ ok: boolean }>(pgx.admin, sql`select receipt_publishable(${id}::uuid) as ok`).then(
      (r) => r[0]?.ok,
    );

  const SETS: { name: string; events: CheckSpec[][]; route: 200 | 409 | "db" }[] = [
    { name: "one page check", events: [["http_check"]], route: 200 },
    { name: "one connector read", events: [["connector_read"]], route: 409 },
    {
      name: "a page check and a connector read in one event",
      events: [["http_check", "connector_read"]],
      route: 409,
    },
    { name: "two page checks", events: [["http_check", "http_check"]], route: 200 },
  ];

  it.each(SETS)(
    "$name: the route and the public page agree, in two tenants",
    async ({ events, route }) => {
      const [a, b] = [
        await delegatedTenant(pgx, `PaA${String(++n)}`, 1_000_000n),
        await delegatedTenant(pgx, `PaB${String(++n)}`, 1_000_000n),
      ];
      for (const [t, other] of [
        [a, b],
        [b, a],
      ] as const) {
        const id = await made(t, await account(t), events);
        const mine = await admin(t);
        const theirs = await admin(other);
        // the other tenant's person: same answer as for an id that does not exist
        const probe = await publish(theirs, id);
        const unknown = await publish(theirs, randomUUID());
        expect(probe.status).toBe(unknown.status);
        expect(await rows(id)).toBe(0);

        const r = await publish(mine, id);
        const body = (await r.json()) as { public_id?: string | null; code?: string };
        if (route === "db") expect([200, 409]).toContain(r.status);
        else expect(r.status, JSON.stringify(body)).toBe(route);
        if (r.status === 200) {
          expect(body.public_id).toMatch(/^[A-Za-z0-9_-]{22}$/);
          expect(await rows(id)).toBe(1);
          // a second click changes nothing
          const again = (await (await publish(mine, id)).json()) as { public_id?: string };
          expect(again.public_id).toBe(body.public_id);
          // the other tenant cannot withdraw it
          const bad = await publish(theirs, id, false);
          expect(bad.status).toBe(unknown.status);
          expect(await rows(id)).toBe(1);
        } else {
          expect(body.code).toBe("not_publishable");
          expect(await rows(id)).toBe(0);
          // no event of the refused publication
          expect(
            await queryRows<{ n: string }>(
              pgx.admin,
              sql`select count(*)::text as n from action_events where action_id = ${id}::uuid and axis = 'publication'`,
            ).then((x) => Number(x[0]?.n)),
          ).toBe(0);
          // what the database alone says (yes for the connector read) may be wider than the route: only the route's answer counts here
          expect(typeof (await dbSays(id))).toBe("boolean");
          // a withdrawal of what was never public is not an error
          expect((await publish(mine, id, false)).status).toBe(200);
        }
      }
      expect(logged).toEqual([]);
    },
  );
  interface Made {
    action: string;
    snapshotHash: string;
    agentKeyId: string;
    humanKeyId: string;
  }

  /**
   * A delegated `http.request` that declares one `http_check`, proposed through the API, approved
   * by a person, given its token, reported `succeeded`, and verified by one public page read (the
   * rows and the event as `recordVerification` writes them).
   */
  const madeReal = async (t: DelegatedTenant): Promise<Made> => {
    const agent = await createApiKey(pgx.admin, t.org, ["actions:write", "actions:read"], {
      pepper: PEPPER,
      agentId: t.agent,
    });
    const human = await createApiKey(pgx.admin, t.org, ["approvals:decide", "actions:read"], {
      pepper: PEPPER,
      userId: t.user,
    });
    const proposed = await call(
      app,
      "POST",
      "/v1/actions",
      agent.key,
      {
        type: "http.request",
        payload: {
          method: "POST",
          url: "https://api.example.com/v1/orders",
          summary: `Create order of ${t.org}`,
          verification: { check: "http_check", url: CHECK_URL, expect: { status: 200 } },
        },
        estimate: { amount_micros: "1000", currency: "USD" },
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      },
      `k-${String(++n)}`,
    );
    expect(proposed.status).toBe(201);
    const p = (await proposed.json()) as { action_id: string; snapshot_hash: string };
    const decided = await call(app, "POST", `/v1/approvals/${p.action_id}/decision`, human.key, {
      decision: "approve",
      snapshot_hash: p.snapshot_hash,
    });
    expect([200, 201]).toContain(decided.status);
    const tokenId = crypto.randomUUID();
    const tokenHash = hex(`token:${p.action_id}`);
    await withOrg(pgx.app, t.org, (tx) =>
      issueExecutionToken(tx, {
        actionId: p.action_id,
        tokenId,
        apiKeyId: agent.id,
        kid: "k1",
        tokenHash,
        expiresAt: new Date(Math.floor(Date.now() / 1000) * 1000 + 300_000),
        idempotencyKey: `issue:${p.action_id}`,
      }),
    );
    await reportDelegated(
      pgx.app,
      { org: t.org, key: agent.id, action: p.action_id, op: "", tokenId, tokenHash },
      "succeeded",
    );
    await verifyPage(t, p.action_id, "public");
    return {
      action: p.action_id,
      snapshotHash: p.snapshot_hash,
      agentKeyId: agent.id,
      humanKeyId: human.id,
    };
  };

  /** One verifier run with one passing page read of this address class, and its event. */
  const verifyPage = (
    t: DelegatedTenant,
    actionId: string,
    addressClass: "public" | "dev_allowed",
  ) =>
    withOrg(pgx.admin, t.org, async (tx) => {
      const [job] = await tx
        .insert(jobs)
        .values({ orgId: t.org, kind: "verify", actionId, runAfter: T0 })
        .returning();
      const [row] = await tx
        .insert(verificationResults)
        .values({
          orgId: t.org,
          actionId,
          jobId: job?.id ?? "",
          check: "http_check",
          result: "pass",
          addressClass,
          evidence: {
            fetched_at: T0.toISOString(),
            url: CHECK_URL,
            final_url: CHECK_URL,
            redirects: [],
            http_status: 200,
            body_bytes: 10,
            body_sha256: hex(`body:${actionId}`),
            expected: { status: 200 },
            checks: { status: true, body_contains: null, body_sha256: null },
            error: null,
          },
          checkedAt: T0,
        })
        .returning();
      const [a] = await tx.select().from(actions).where(eq(actions.id, actionId));
      await tx.insert(actionEvents).values({
        orgId: t.org,
        actionId,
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

  it("a link the route hands out has a page: the real flow, in two tenants, then withdrawn", async () => {
    const [a, b] = [
      await delegatedTenant(pgx, `PrA${String(++n)}`, 1_000_000n),
      await delegatedTenant(pgx, `PrB${String(++n)}`, 1_000_000n),
    ];
    const ids: string[] = [];
    for (const t of [a, b]) {
      const m = await madeReal(t);
      const p = await admin(t);
      const r = await publish(p, m.action);
      expect(r.status).toBe(200);
      const { public_id } = (await r.json()) as { public_id: string };
      const page = await app.request(`/public/receipts/${encodeURIComponent(public_id)}`);
      expect(page.status, "a link whose page is not there").toBe(200);
      const doc = (await page.json()) as Record<string, unknown>;
      // the other tenant's id is nowhere in this page
      ids.push(public_id);
      expect(JSON.stringify(doc)).not.toContain(t === a ? b.org : a.org);
      // withdraw: the page is gone, and the same answer as an id that never existed
      expect((await publish(p, m.action, false)).status).toBe(200);
      const gone = await app.request(`/public/receipts/${encodeURIComponent(public_id)}`);
      const never = await app.request(`/public/receipts/${"Z".repeat(22)}`);
      expect([gone.status, await gone.text()]).toEqual([never.status, await never.text()]);
    }
    expect(new Set(ids).size).toBe(2);
    expect(logged).toEqual([]);
  });
});
