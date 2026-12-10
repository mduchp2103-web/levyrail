// REAL POSTGRES, ADR-014 §4: `sandbox` on the receipt and on the policy preview row, under role
// levyrail_app. Two tenants (A, B), each with its own site, agent, user, session, real budget, and
// a real and a sandbox key of the same agent. Every action here comes through the API.
import { randomUUID } from "node:crypto";
import { ActionReceiptV1, ActionStatusV1, PolicyPreviewResponse } from "@levyrail/contracts/api";
import { createApiKey } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type DelegatedTenant,
  delegatedTenant,
} from "../../../packages/db/test/delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import {
  SESSION_COOKIE,
  csrfToken,
  newSessionSecret,
  sealSession,
} from "../src/auth/session-cookie.js";
import { createApp } from "../src/index.js";
import { PEPPER, call } from "./actions-harness.js";

const SECRET = "s".repeat(40);
const DRAFT = { schema: "levyrail.policy.v1", default: "REQUIRE_APPROVAL", rules: [] };

describePg("sandbox on the receipt and the preview row (ADR-014 §4, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SECRET },
      logger: { error: () => undefined },
      sandboxBudgetLimitMicros: 5_000_000n,
    });
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** A person of the org: a session for the preview and a key for the receipts. */
  const person = async (t: DelegatedTenant) => {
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
    const { key } = await createApiKey(pgx.admin, t.org, ["actions:read", "receipts:read"], {
      pepper: PEPPER,
      userId: t.user,
    });
    return {
      key,
      cookie: `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}`,
      csrf: csrfToken(SECRET, id),
    };
  };
  const tenant = async (name: string) => {
    const t = await delegatedTenant(pgx, name, 100_000_000n);
    const agentKey = async (sandbox: boolean) =>
      (
        await createApiKey(pgx.admin, t.org, ["actions:write", "actions:read", "receipts:read"], {
          pepper: PEPPER,
          agentId: t.agent,
          sandbox,
        })
      ).key;
    const keys = { real: await agentKey(false), sandbox: await agentKey(true) };
    const propose = async (key: string): Promise<string> => {
      const r = await call(
        app,
        "POST",
        "/v1/actions",
        key,
        {
          type: "custom.send_note",
          payload: { to: "ops", text: "hello" },
          estimate: { amount_micros: "1000", currency: "USD" },
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        },
        `k-${randomUUID()}`,
      );
      expect(r.status).toBe(201);
      return ((await r.json()) as { action_id: string }).action_id;
    };
    return {
      t,
      keys,
      who: await person(t),
      real: await propose(keys.real),
      sand: await propose(keys.sandbox),
    };
  };
  const receipt = async (key: string, id: string) => {
    const r = await call(app, "GET", `/v1/actions/${id}/receipt`, key);
    expect(r.status).toBe(200);
    const body = (await r.json()) as Record<string, unknown>;
    // The contract parses it, and the field itself is on the wire, not filled in by the parser.
    ActionReceiptV1.parse(body);
    return body;
  };

  it("the receipt says which kind the action is, to its own key and to a person, per tenant", async () => {
    const a = await tenant("SrA1");
    const b = await tenant("SrB1");
    for (const o of [a, b]) {
      expect((await receipt(o.keys.real, o.real)).sandbox).toBe(false);
      expect((await receipt(o.keys.sandbox, o.sand)).sandbox).toBe(true);
      // A person of the org reads both kinds, each labelled.
      expect((await receipt(o.who.key, o.real)).sandbox).toBe(false);
      expect((await receipt(o.who.key, o.sand)).sandbox).toBe(true);
    }
    // The label does not open a receipt to the other kind of key or to the other tenant.
    for (const [key, id] of [
      [a.keys.real, a.sand],
      [a.keys.sandbox, a.real],
      [b.who.key, a.sand],
      [b.keys.sandbox, a.sand],
    ] as const)
      expect((await call(app, "GET", `/v1/actions/${id}/receipt`, key)).status).toBe(404);
  });

  it("the status says which kind the action is, to its own key and to a person, per tenant", async () => {
    const a = await tenant("SrA3");
    const b = await tenant("SrB3");
    const status = async (key: string, id: string) => {
      const r = await call(app, "GET", `/v1/actions/${id}`, key);
      expect(r.status).toBe(200);
      const body = (await r.json()) as Record<string, unknown>;
      ActionStatusV1.parse(body);
      return body.sandbox;
    };
    for (const o of [a, b]) {
      expect(await status(o.keys.real, o.real)).toBe(false);
      expect(await status(o.keys.sandbox, o.sand)).toBe(true);
      expect(await status(o.who.key, o.real)).toBe(false);
      expect(await status(o.who.key, o.sand)).toBe(true);
    }
    for (const [key, id] of [
      [a.keys.real, a.sand],
      [a.keys.sandbox, a.real],
      [b.who.key, a.sand],
    ] as const)
      expect((await call(app, "GET", `/v1/actions/${id}`, key)).status).toBe(404);
  });

  it("the preview shows a person both kinds of their org, each row labelled, none of the other tenant", async () => {
    const a = await tenant("SrA2");
    const b = await tenant("SrB2");
    const preview = async (o: typeof a) => {
      const r = await app.request("/v1/policy/preview", {
        method: "POST",
        headers: {
          Cookie: o.who.cookie,
          "X-CSRF-Token": o.who.csrf,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ document: DRAFT, period_days: 7 }),
      });
      expect(r.status).toBe(200);
      const body = (await r.json()) as { data: Record<string, unknown>[] };
      PolicyPreviewResponse.parse(body);
      return body.data.map((row) => [row.action_id, row.sandbox]);
    };
    expect(await preview(a)).toEqual([
      [a.sand, true],
      [a.real, false],
    ]);
    expect(await preview(b)).toEqual([
      [b.sand, true],
      [b.real, false],
    ]);
  });
});
