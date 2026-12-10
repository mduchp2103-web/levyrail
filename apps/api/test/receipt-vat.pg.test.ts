// REAL POSTGRES, ADR-012 §2.5 and §2.6, api-spec §4.13: the receipt's `vat`, read through the API
// under role levyrail_app. Two tenants (A, B), each with its own site, agent and user. The action
// is proposed, approved and reported through the db functions (the propose route does not take
// `vat` yet); the block is stored as the worker's `vat.info` job stores it. Nothing calls VIES.
import { randomUUID } from "node:crypto";
import { createRegistry, httpRequestAdapter } from "@levyrail/actions-core";
import { ActionReceiptV1 } from "@levyrail/contracts/api";
import {
  actions,
  claimJobs,
  createApiKey,
  decideApproval,
  issueExecutionTokenChecked,
  proposeGenericAction,
  reportExecutionResult,
  storeVatInfo,
  withOrg,
} from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { hex } from "../../../packages/db/test/action-fixtures.js";
import {
  type DelegatedTenant,
  delegatedTenant,
} from "../../../packages/db/test/delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { createApp } from "../src/index.js";
import { PEPPER, call } from "./actions-harness.js";

const registry = createRegistry([httpRequestAdapter]);
const HOUR = 3_600_000;
const RATES = "eu-vat-2026-10-01";
const facts = (customer: string) =>
  ({
    supply_kind: "electronic_service",
    supplier_country: "PL",
    customer_country: customer,
    customer_territory: "mainland",
    single_establishment: true,
    customer_kind: "business",
    customer_vat_id: `${customer}123456789`,
    net_amount: "100000000",
    currency: "EUR",
  }) as const;
/** A block as the pure package makes it: no `version` and no `as_of`, which the row holds. */
const block = (outcome: "reverse_charge" | "not_checked", taxedIn: string) => ({
  outcome,
  reason: outcome === "not_checked" ? "vies_unavailable" : null,
  rule_row: outcome === "not_checked" ? 4 : 5,
  taxed_in: outcome === "not_checked" ? null : taxedIn,
  rate: null,
  candidate_rates: null,
  net_amount: "100000000",
  currency: "EUR",
  tax_exact: null,
  tax_display: null,
  vies:
    outcome === "not_checked"
      ? null
      : { result: "valid", checked_at: "2026-12-10T10:00:00.000Z", consultation_number: null },
  rates_table: { snapshot_id: RATES, date: "2026-10-01" },
  note: "not_an_invoice",
});

describePg("the receipt's vat (ADR-012 §2.5, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: ReturnType<typeof createApp>;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: "s".repeat(40) },
      logger: { error: () => undefined },
    });
  });
  afterAll(async () => {
    await pgx.close();
  });

  const tenant = async (name: string) => {
    const t = await delegatedTenant(pgx, `${name}${String(++n)}`, 1_000_000n);
    const { key } = await createApiKey(pgx.admin, t.org, ["actions:read", "receipts:read"], {
      pepper: PEPPER,
      userId: t.user,
    });
    return { t, key };
  };
  const propose = async (t: DelegatedTenant, vat: ReturnType<typeof facts> | null) => {
    const now = new Date();
    const p = await withOrg(pgx.app, t.org, (tx) =>
      proposeGenericAction(
        tx,
        { orgId: t.org, agentId: t.agent },
        {
          idempotencyKey: `sale-${String(++n)}`,
          type: "http.request",
          payload: {
            method: "POST",
            url: "https://api.example.com/v1/orders",
            summary: `Create order ${String(n)}`,
            verification: {
              check: "http_check",
              url: "https://shop.example.com/orders/1",
              expect: { status: 200 },
            },
          },
          estimate: { amount_micros: "10", currency: "USD" },
          expiresAt: new Date(now.getTime() + HOUR),
          maxExpiresAt: new Date(now.getTime() + 7 * 24 * HOUR),
          registry,
          refuseUnderKillSwitch: true,
          apiKeyId: t.keys[0],
          ...(vat === null ? {} : { vat }),
        },
        now,
      ),
    );
    return p.actionId;
  };
  /** Proposed, approved, token issued and reported `succeeded`: the settlement queues the job. */
  const settle = async (t: DelegatedTenant, vat: ReturnType<typeof facts> | null) => {
    const action = await propose(t, vat);
    await withOrg(pgx.app, t.org, async (tx) => {
      const [a] = await tx
        .select({ h: actions.snapshotHash })
        .from(actions)
        .where(sql`${actions.id} = ${action}`);
      await decideApproval(
        tx,
        { orgId: t.org, userId: t.user },
        action,
        { decision: "approve", snapshotHash: a?.h ?? "" },
        new Date(),
      );
    });
    const tokenId = randomUUID();
    const tokenHash = hex(`token:${action}`);
    await issueExecutionTokenChecked(
      pgx.app,
      t.org,
      {
        actionId: action,
        tokenId,
        apiKeyId: t.keys[0],
        kid: "k1",
        tokenHash,
        expiresAt: new Date(Math.floor(Date.now() / 1000) * 1000 + 300_000),
        idempotencyKey: `issue:${action}`,
      },
      new Date(),
    );
    await withOrg(pgx.app, t.org, (tx) =>
      reportExecutionResult(tx, {
        actionId: action,
        tokenId,
        tokenHash,
        apiKeyId: t.keys[0],
        outcome: "succeeded",
        externalActionId: null,
        cost: { state: "unknown" },
        idempotencyKey: `report:${action}`,
        fingerprint: hex(`body:${action}`),
      }),
    );
    return action;
  };
  const claimed = new Map<string, { jobId: string; claimToken: string }>();
  /** One run of the `vat.info` job: claim it, store the block, close it (a retry queues the next). */
  const run = async (
    t: DelegatedTenant,
    action: string,
    stored: Record<string, unknown>,
    retry: boolean,
  ) => {
    // One claim takes every due job, of both tenants: keep the others for their own run.
    for (const j of await claimJobs(pgx.app, new Date(), 60, 50, ["vat.info"]))
      claimed.set(j.actionId, j);
    const job = claimed.get(action);
    if (job === undefined) throw new Error("no vat.info job to claim");
    claimed.delete(action);
    await withOrg(pgx.app, t.org, (tx) =>
      storeVatInfo(tx, {
        jobId: job.jobId,
        claimToken: job.claimToken,
        actionId: action,
        check: null,
        block: stored,
        ratesSnapshotId: RATES,
        retryAfter: retry ? new Date(Date.now() - 1000) : null,
      }),
    );
  };
  const vatOf = async (key: string, action: string) => {
    const r = await call(app, "GET", `/v1/actions/${action}/receipt`, key);
    expect(r.status).toBe(200);
    const body = (await r.json()) as Record<string, unknown>;
    ActionReceiptV1.parse(body);
    // On the wire, not filled in by the parser.
    expect(Object.hasOwn(body, "vat")).toBe(true);
    return body.vat as Record<string, unknown> | null;
  };
  const asOfOf = async (action: string) => {
    const r: unknown = await pgx.admin.execute(
      sql`select as_of as t from vat_info_blocks where action_id = ${action}::uuid and version = 1`,
    );
    const t = (r as { rows: { t: Date | string }[] }).rows[0]?.t;
    return t === undefined ? undefined : new Date(t).toISOString();
  };

  it("null without facts or before settlement, pending until the first block, then the latest version, per tenant", async () => {
    const a = await tenant("RvA");
    const b = await tenant("RvB");
    const plain = await settle(a.t, null);
    const waiting = await propose(a.t, facts("DE"));
    const sale = await settle(a.t, facts("DE"));
    const saleB = await settle(b.t, facts("FR"));
    expect(await vatOf(a.key, plain)).toBeNull();
    expect(await vatOf(a.key, waiting)).toBeNull();
    expect(await vatOf(a.key, sale)).toEqual({ status: "pending" });
    expect(await vatOf(b.key, saleB)).toEqual({ status: "pending" });

    // Version 1: VIES did not answer; the job is queued again.
    await run(a.t, sale, block("not_checked", "DE"), true);
    const asOf = await asOfOf(sale);
    expect(await vatOf(a.key, sale)).toEqual({
      ...block("not_checked", "DE"),
      version: 1,
      as_of: asOf,
    });
    // B's action is untouched by A's block, and B cannot read A's receipt at all.
    expect(await vatOf(b.key, saleB)).toEqual({ status: "pending" });
    expect((await call(app, "GET", `/v1/actions/${sale}/receipt`, b.key)).status).toBe(404);

    // Version 2 keeps the settlement time; the receipt shows the latest version only.
    await run(a.t, sale, block("reverse_charge", "DE"), false);
    expect(await vatOf(a.key, sale)).toEqual({
      ...block("reverse_charge", "DE"),
      version: 2,
      as_of: asOf,
    });
    await run(b.t, saleB, block("reverse_charge", "FR"), false);
    expect(await vatOf(b.key, saleB)).toMatchObject({
      outcome: "reverse_charge",
      taxed_in: "FR",
      version: 1,
    });
    expect(await vatOf(a.key, sale)).toMatchObject({ taxed_in: "DE", version: 2 });
  });

  it("the row's version and settlement time win over the same keys in a stored block", async () => {
    const a = await tenant("RvA");
    const b = await tenant("RvB");
    const sale = await settle(a.t, facts("DE"));
    const saleB = await settle(b.t, facts("FR"));
    const lying = {
      ...block("reverse_charge", "DE"),
      version: 7,
      as_of: "2020-01-01T00:00:00.000Z",
    };
    await run(a.t, sale, lying, false);
    await run(b.t, saleB, block("reverse_charge", "FR"), false);
    expect(await vatOf(a.key, sale)).toMatchObject({ version: 1, as_of: await asOfOf(sale) });
    expect(await vatOf(b.key, saleB)).toMatchObject({ version: 1, as_of: await asOfOf(saleB) });
  });

  it("an erased org's receipt shows no vat; the other tenant's block does not change", async () => {
    const a = await tenant("RvA");
    const b = await tenant("RvB");
    const sale = await settle(a.t, facts("DE"));
    const saleB = await settle(b.t, facts("FR"));
    await run(a.t, sale, block("reverse_charge", "DE"), false);
    await run(b.t, saleB, block("reverse_charge", "FR"), false);
    const before = await vatOf(b.key, saleB);
    expect(await vatOf(a.key, sale)).toMatchObject({ version: 1 });
    // As `erase_account()` does it: lock, marker, redaction.
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`select erasure_lock(${a.t.org}::uuid)`);
      await tx.execute(
        sql`with p as (insert into people (id, email) values (gen_random_uuid(), 'gone-' || ${a.t.org} || '@example.test') returning id),
                 q as (insert into erasure_requests (id, person_id, org_ids, email_sha256, requested_by, reason, counts)
                       select gen_random_uuid(), p.id, array[${a.t.org}]::uuid[], ${"ef".repeat(32)}, 'op', 'asked', '{}'::jsonb from p returning id)
            insert into org_content_erasures (org_id, erased_at, erasure_request_id)
            select ${a.t.org}::uuid, now(), q.id from q`,
      );
      await tx.execute(sql`select * from erasure_redact(${a.t.org}::uuid)`);
    });
    expect(await vatOf(a.key, sale)).toBeNull();
    expect(await vatOf(b.key, saleB)).toEqual(before);
  });
});
