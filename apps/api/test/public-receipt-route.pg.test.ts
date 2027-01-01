// REAL POSTGRES, ADR-005 §2.11 / api-spec §6.6: `GET /public/receipts/{public_id}` under role
// levyrail_app. No credential: the id alone finds the action (through `public_receipt_action`),
// and the receipt is projected by the allowlist. Two tenants (A, B), each with its own site,
// agent, user, budget and keys. Every refusal (unknown, malformed, withdrawn, replaced, never
// published, ineligible, sandbox) is the same answer, byte for byte, header for header.
import { randomBytes } from "node:crypto";
import { PublicReceiptV1 } from "@levyrail/contracts/api";
import {
  actionEvents,
  actions,
  apiKeys,
  createApiKey,
  findPublicReceiptAction,
  issueExecutionToken,
  jobs,
  setReceiptPublication,
  verificationResults,
  withOrg,
} from "@levyrail/db";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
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
import { createApp } from "../src/index.js";
import { PEPPER, call } from "./actions-harness.js";
import { awaitSafeWindow } from "./auth/window-guard.js";

const CHECK_URL = "https://api.example.com/orders/1234";
const path = (id: string) => `/public/receipts/${encodeURIComponent(id)}`;
const mint = () => randomBytes(16).toString("base64url");

interface Answer {
  status: number;
  text: string;
  headers: [string, string][];
}
const answer = async (r: Response): Promise<Answer> => ({
  status: r.status,
  text: await r.text(),
  headers: [...r.headers.entries()].sort(([a], [b]) => a.localeCompare(b)),
});

describePg("GET /public/receipts/{public_id} (ADR-005 §2.11, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: ReturnType<typeof createApp>;
  let logged: unknown[][] = [];
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      logger: { error: (...a: unknown[]) => void logged.push(a) },
    });
  });
  afterAll(async () => {
    await pgx.close();
  });
  beforeEach(() => {
    logged = [];
  });

  const get = (id: string, a = app) => a.request(path(id));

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
  const made = async (t: DelegatedTenant): Promise<Made> => {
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
          verification: {
            check: "http_check",
            url: CHECK_URL,
            expect: { status: 200, body_contains: "1234" },
          },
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
    await verify(t, p.action_id, "public");
    return {
      action: p.action_id,
      snapshotHash: p.snapshot_hash,
      agentKeyId: agent.id,
      humanKeyId: human.id,
    };
  };

  /** One verifier run with one passing page read of this address class, and its event. */
  const verify = (t: DelegatedTenant, actionId: string, addressClass: "public" | "dev_allowed") =>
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
            expected: { status: 200, body_contains: true, body_sha256: false },
            checks: { status: true, body_contains: true, body_sha256: null },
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

  /** The selection, by a person of the action's own org (as the publication route makes it). */
  const publish = async (t: DelegatedTenant, actionId: string, on: boolean) =>
    (
      await withOrg(pgx.app, t.org, (tx) =>
        setReceiptPublication(tx, { actionId, userId: t.user, public: on }),
      )
    ).publicId;

  const pair = async () => {
    const k = String(++n);
    return {
      a: await delegatedTenant(pgx, `PrA${k}`, 1_000_000n),
      b: await delegatedTenant(pgx, `PrB${k}`, 1_000_000n),
    };
  };

  /** Every id of a tenant that a public page must never show. */
  const privateIds = async (t: DelegatedTenant, m: Made) => {
    const ops = await queryRows<{ id: string }>(
      pgx.admin,
      sql`select id::text as id from model_operations where action_id = ${m.action}::uuid`,
    );
    const tokens = await queryRows<{ id: string }>(
      pgx.admin,
      sql`select id::text as id from execution_tokens where action_id = ${m.action}::uuid`,
    );
    const rows = await queryRows<{ id: string }>(
      pgx.admin,
      sql`select id::text as id from verification_results where action_id = ${m.action}::uuid`,
    );
    return [
      t.org,
      t.user,
      t.agent,
      t.site,
      t.budget,
      ...t.keys,
      m.agentKeyId,
      m.humanKeyId,
      ...ops.map((r) => r.id),
      ...tokens.map((r) => r.id),
      ...rows.map((r) => r.id),
      "api.example.com",
      "shop.example.com",
      "Create order",
    ];
  };

  it("answers the published receipt: the exact generic body, no-store, no cookie, nothing private", async () => {
    const { a, b } = await pair();
    const ma = await made(a);
    const mb = await made(b);
    for (const [t, m, other] of [
      [a, ma, b],
      [b, mb, a],
    ] as const) {
      const id = await publish(t, m.action, true);
      if (id === null) throw new Error("not published");
      const r = await get(id);
      expect(r.status).toBe(200);
      expect(r.headers.get("Cache-Control")).toBe("no-store");
      expect(r.headers.get("Set-Cookie")).toBeNull();
      const text = await r.text();
      const body = PublicReceiptV1.parse(JSON.parse(text));
      expect(JSON.parse(text)).toEqual({
        schema: "levyrail.public_receipt.v1",
        action_id: m.action,
        type: "http.request",
        snapshot: { hash: m.snapshotHash },
        verification: {
          checks: [{ check: "http_check", result: "pass", checked_at: T0.toISOString() }],
        },
        undone: null,
      });
      expect(body.action_id).toBe(m.action);
      for (const secret of [...(await privateIds(t, m)), ...(await privateIds(other, m))])
        expect(text.includes(secret), secret).toBe(false);
    }
    expect(logged).toEqual([]);
  });

  it("every refusal is the unknown id's answer, byte for byte, and nothing is logged", async () => {
    const { a, b } = await pair();
    const ma = await made(a);
    const mb = await made(b);
    const unknown = await answer(await get(mint()));
    expect(unknown.status).toBe(404);
    expect(new Map(unknown.headers).get("cache-control")).toBe("no-store");
    expect(new Map(unknown.headers).has("set-cookie")).toBe(false);
    const cases: Record<string, string> = {};

    // Malformed: wrong length, a NUL, not base64url, an action id.
    cases["21 characters"] = mint().slice(0, 21);
    cases["23 characters"] = `${mint()}A`;
    cases["a NUL"] = `${mint().slice(0, 21)}\0`;
    cases["not base64url"] = "!".repeat(22);
    cases["dots"] = ".".repeat(22);
    cases["an action id"] = ma.action;

    // Withdrawn.
    const withdrawn = await publish(a, ma.action, true);
    await publish(a, ma.action, false);
    cases.withdrawn = withdrawn ?? "";
    // Replaced: published again, the first id stays gone.
    const replacedOld = await publish(b, mb.action, true);
    await publish(b, mb.action, false);
    const replacedNew = await publish(b, mb.action, true);
    cases.replaced = replacedOld ?? "";
    expect((await get(replacedNew ?? "")).status).toBe(200);

    // Never published: an eligible action of A has no id; any id is unknown.
    await made(a);
    cases["never published"] = mint();

    // Ineligible: published, then verified again on a development address.
    const later = await made(a);
    const ineligible = await publish(a, later.action, true);
    expect((await get(ineligible ?? "")).status).toBe(200);
    await verify(a, later.action, "dev_allowed");
    cases.ineligible = ineligible ?? "";

    // A sandbox action's, its publication forced in with the triggers off.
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
    await verify(a, s.action, "public");
    const forced = mint();
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`insert into receipt_publications (id, org_id, action_id, public, public_id, actor_user_id)
            values (gen_random_uuid(), ${a.org}::uuid, ${s.action}::uuid, true, ${forced}, ${a.user}::uuid)`,
      );
    });
    cases.sandbox = forced;

    for (const [name, id] of Object.entries(cases)) {
      expect(id, name).not.toBe("");
      expect(await answer(await get(id)), name).toEqual(unknown);
    }
    expect(logged).toEqual([]);
  });

  it("an id shows its own tenant's action only: B's id is B's receipt, A's withdrawal does not touch it", async () => {
    const { a, b } = await pair();
    const ma = await made(a);
    const mb = await made(b);
    const ida = await publish(a, ma.action, true);
    const idb = await publish(b, mb.action, true);
    const ra = PublicReceiptV1.parse(await (await get(ida ?? "")).json());
    const rb = PublicReceiptV1.parse(await (await get(idb ?? "")).json());
    expect(ra.action_id).toBe(ma.action);
    expect(rb.action_id).toBe(mb.action);
    await publish(a, ma.action, false);
    expect((await get(ida ?? "")).status).toBe(404);
    expect(PublicReceiptV1.parse(await (await get(idb ?? "")).json()).action_id).toBe(mb.action);
    expect(logged).toEqual([]);
  });

  it("the per-IP limit of /public answers 429, no-store, after the configured number", async () => {
    const { a } = await pair();
    const m = await made(a);
    const id = await publish(a, m.action, true);
    const limited = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      logger: { error: (...x: unknown[]) => void logged.push(x) },
      rateLimit: {
        ipHashKey: "k".repeat(32),
        socketAddress: () => "198.51.100.23",
        publicIpPerMinute: 3,
        logger: { error: (...x: unknown[]) => void logged.push(x) },
      },
    });
    await awaitSafeWindow();
    expect((await get(id ?? "", limited)).status).toBe(200);
    expect((await get(mint(), limited)).status).toBe(404);
    expect((await get(id ?? "", limited)).status).toBe(200);
    const over = await get(id ?? "", limited);
    expect(over.status).toBe(429);
    expect(over.headers.get("Cache-Control")).toBe("no-store");
    expect(await over.text()).not.toContain(m.action);
    expect(logged).toEqual([]);
  });

  it("no log line and no answer holds a public id when the read fails unexpectedly", async () => {
    const { a } = await pair();
    const m = await made(a);
    const id = (await publish(a, m.action, true)) ?? "";
    // A database that is not there: the driver's error names the query and its parameters.
    const url = new URL(process.env.DATABASE_URL ?? "");
    url.pathname = `/levyrail_absent_${randomBytes(6).toString("hex")}`;
    const pool = new pg.Pool({ connectionString: url.toString() });
    pool.on("error", () => undefined);
    const db = drizzle(pool) as unknown as typeof pgx.app;
    try {
      // (the raw error does hold the id: this is what the route must not pass on)
      const raw = await findPublicReceiptAction(db, id).then(
        () => "",
        (e: unknown) => JSON.stringify(e, Object.getOwnPropertyNames(e)),
      );
      expect(raw).toContain(id);
      const broken = createApp({
        db,
        apiKey: { pepper: PEPPER },
        logger: { error: (...x: unknown[]) => void logged.push(x) },
      });
      const r = await get(id, broken);
      expect(r.status).toBe(500);
      expect(r.headers.get("Cache-Control")).toBe("no-store");
      expect(await r.text()).not.toContain(id);
      expect(logged.length).toBeGreaterThan(0);
      // Every own property of an error too (message, stack, cause, the driver's query and params).
      const lines = JSON.stringify(logged, (_k, v: unknown) =>
        v instanceof Error
          ? Object.fromEntries(Object.getOwnPropertyNames(v).map((k) => [k, Reflect.get(v, k)]))
          : v,
      );
      expect(lines).not.toContain(id);
    } finally {
      await pool.end();
    }
  });
});
