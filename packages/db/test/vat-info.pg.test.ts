// REAL POSTGRES (ADR-012 §2.3 to §2.5; docs/debut/f7-vat-spec.md §4, §7) under role levyrail_app:
// the `vat.info` job queued at settlement, the stored checks and block versions, and what the
// receipt reads. Every case makes its own two tenants (A, B); nothing here calls VIES.
import { createRegistry, httpRequestAdapter } from "@levyrail/actions-core";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  actions,
  cancelAction,
  claimJobs,
  decideApproval,
  issueExecutionTokenChecked,
  proposeGenericAction,
  readVatJob,
  readVatReceipt,
  reportExecutionResult,
  storeVatInfo,
  transition,
  withOrg,
} from "../src/index.js";
import { hex } from "./action-fixtures.js";
import { type DelegatedTenant, delegatedTenant } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const registry = createRegistry([httpRequestAdapter]);
const HOUR = 3_600_000;
const facts = {
  supply_kind: "electronic_service",
  supplier_country: "PL",
  customer_country: "DE",
  customer_territory: "mainland",
  single_establishment: true,
  customer_kind: "business",
  customer_vat_id: "DE123456789",
  net_amount: "100000000",
  currency: "EUR",
} as const;
const RATES = "eu-vat-2026-10-01";
const notChecked = { outcome: "not_checked", reason: "vies_unavailable", rule_row: 4 };
const reverse = { outcome: "reverse_charge", reason: null, rule_row: 5, taxed_in: "DE" };

describePg("VAT information: job, checks and block versions (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
  });
  afterAll(async () => {
    await pgx.close();
  });

  const pair = async (): Promise<[DelegatedTenant, DelegatedTenant]> => {
    const k = String(++n);
    return [
      await delegatedTenant(pgx, `ViA${k}`, 1_000_000n),
      await delegatedTenant(pgx, `ViB${k}`, 1_000_000n),
    ];
  };
  const propose = async (t: DelegatedTenant, vat: typeof facts | undefined) => {
    const now = new Date();
    const p = await withOrg(app, t.org, (tx) =>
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
          ...(vat === undefined ? {} : { vat }),
        },
        now,
      ),
    );
    return p.actionId;
  };
  const decide = (t: DelegatedTenant, action: string, decision: "approve" | "reject") =>
    withOrg(app, t.org, async (tx) => {
      const [a] = await tx
        .select({ h: actions.snapshotHash })
        .from(actions)
        .where(sql`${actions.id} = ${action}`);
      await decideApproval(
        tx,
        { orgId: t.org, userId: t.user },
        action,
        { decision, snapshotHash: a?.h ?? "" },
        new Date(),
      );
    });
  /** Proposed, approved, token issued, and reported with `outcome`. */
  const settle = async (
    t: DelegatedTenant,
    outcome: "succeeded" | "failed" | "unknown",
    /** `null`: a proposal without VAT facts. */
    vat: typeof facts | null = facts,
  ) => {
    const action = await propose(t, vat ?? undefined);
    await decide(t, action, "approve");
    const tokenId = crypto.randomUUID();
    const tokenHash = hex(`token:${action}`);
    await issueExecutionTokenChecked(
      app,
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
    await withOrg(app, t.org, (tx) =>
      reportExecutionResult(tx, {
        actionId: action,
        tokenId,
        tokenHash,
        apiKeyId: t.keys[0],
        outcome,
        externalActionId: null,
        cost: { state: "unknown" },
        idempotencyKey: `report:${action}`,
        fingerprint: hex(`body:${action}`),
      }),
    );
    return action;
  };
  const jobsOf = async (action: string) =>
    (
      await queryRows<{ status: string }>(
        pgx.admin,
        sql`select status from jobs where action_id = ${action}::uuid and kind = 'vat.info'
            order by created_at, id`,
      )
    ).map((j) => j.status);
  const rowsOf = async (action: string) => ({
    checks: (
      await queryRows<{ attempt: number; result: string; consultation_number: string | null }>(
        pgx.admin,
        sql`select attempt, result, consultation_number from vat_checks
            where action_id = ${action}::uuid order by attempt`,
      )
    ).map((c) => `${String(c.attempt)}:${c.result}:${c.consultation_number ?? "-"}`),
    blocks: (
      await queryRows<{ version: number; outcome: string; as_of: Date | string; rates: string }>(
        pgx.admin,
        sql`select version, block ->> 'outcome' as outcome, as_of, rates_snapshot_id as rates
            from vat_info_blocks where action_id = ${action}::uuid order by version`,
      )
    ).map((b) => ({
      v: b.version,
      outcome: b.outcome,
      asOf: new Date(b.as_of).toISOString(),
      rates: b.rates,
    })),
  });
  /** Claims the due `vat.info` job of `action` as a worker does (no org context). */
  const claim = async (action: string, at = new Date()) => {
    const claimed = await claimJobs(app, at, 60, 50, ["vat.info"]);
    const job = claimed.find((j) => j.actionId === action);
    if (job === undefined) throw new Error("no vat.info job to claim");
    return job;
  };
  const store = (
    t: DelegatedTenant,
    job: { jobId: string; claimToken: string; actionId: string },
    o: {
      check?: { result: string; consultationNumber?: string | null } | null;
      block: Record<string, unknown>;
      retryAfter?: Date | null;
      rates?: string;
    },
  ) =>
    withOrg(app, t.org, (tx) =>
      storeVatInfo(tx, {
        jobId: job.jobId,
        claimToken: job.claimToken,
        actionId: job.actionId,
        check:
          o.check == null
            ? null
            : {
                result: o.check.result as "valid",
                checkedAt: new Date(),
                consultationNumber: o.check.consultationNumber ?? null,
              },
        block: o.block,
        ratesSnapshotId: o.rates ?? RATES,
        retryAfter: o.retryAfter ?? null,
      }),
    );

  it("settlement queues exactly one job, only for an action with facts, in each tenant alone", async () => {
    const [a, b] = await pair();
    const ok = await settle(a, "succeeded");
    const failed = await settle(a, "failed");
    const plain = await settle(a, "succeeded", null);
    const ofB = await settle(b, "succeeded");
    expect(await jobsOf(ok)).toEqual(["queued"]);
    expect(await jobsOf(failed)).toEqual(["queued"]);
    expect(await jobsOf(plain)).toEqual([]);
    expect(await jobsOf(ofB)).toEqual(["queued"]);
    // The receipt: null without facts, pending between settlement and version 1.
    const receipt = (t: DelegatedTenant, action: string) =>
      withOrg(app, t.org, (tx) => readVatReceipt(tx, action));
    expect(await receipt(a, plain)).toBeNull();
    expect(await receipt(a, ok)).toEqual({ status: "pending" });
    expect(await receipt(a, failed)).toEqual({ status: "pending" });
    expect(await receipt(b, ofB)).toEqual({ status: "pending" });
    expect(await receipt(b, ok)).toBeNull();
    // What the worker loads: the facts of the snapshot and the settlement time.
    const loaded = await withOrg(app, a.org, (tx) => readVatJob(tx, ok));
    expect(loaded).toMatchObject({ facts, latest: null, attempts: 0 });
    expect(Math.abs((loaded?.asOf.getTime() ?? 0) - Date.now())).toBeLessThan(60_000);
    expect(await withOrg(app, b.org, (tx) => readVatJob(tx, ok))).toBeNull();
    // The settlement time of A's action is not readable from B's session.
    const asOfSeenBy = async (t: DelegatedTenant) =>
      (
        await withOrg(app, t.org, (tx) =>
          queryRows<{ t: string | null }>(tx, sql`select vat_as_of(${ok}::uuid)::text as t`),
        )
      )[0]?.t;
    expect(await asOfSeenBy(a)).not.toBeNull();
    expect(await asOfSeenBy(b)).toBeNull();
    expect(await withOrg(app, a.org, (tx) => readVatJob(tx, plain))).toBeNull();
  });

  it("an action that never executes gets no job and no block", async () => {
    const [a] = await pair();
    const rejected = await propose(a, facts);
    await decide(a, rejected, "reject");
    const cancelled = await propose(a, facts);
    await withOrg(app, a.org, (tx) =>
      cancelAction(tx, { orgId: a.org, agentId: a.agent }, cancelled, new Date()),
    );
    const waiting = await propose(a, facts);
    const unknown = await settle(a, "unknown");
    for (const action of [rejected, cancelled, waiting, unknown]) {
      expect(await jobsOf(action)).toEqual([]);
      expect(await withOrg(app, a.org, (tx) => readVatReceipt(tx, action))).toBeNull();
    }
    // A person resolves the unknown one: that is its settlement.
    await withOrg(app, a.org, (tx) =>
      transition(
        tx,
        a.org,
        unknown,
        "execution",
        "UNKNOWN",
        "SUCCEEDED",
        { kind: "user", id: a.user },
        "operator",
        new Date(),
        "confirmed_executed",
        { note: "checked" },
      ),
    );
    expect(await jobsOf(unknown)).toEqual(["queued"]);
    expect(await withOrg(app, a.org, (tx) => readVatReceipt(tx, unknown))).toEqual({
      status: "pending",
    });
  });

  it("the job stores the check and version 1 and closes; the receipt reads the block", async () => {
    const [a, b] = await pair();
    const action = await settle(a, "succeeded");
    const ofB = await settle(b, "succeeded");
    const job = await claim(action);
    const asOf = (await withOrg(app, a.org, (tx) => readVatJob(tx, action)))?.asOf.toISOString();
    expect(
      await store(a, job, {
        check: { result: "valid", consultationNumber: "WAPIAAAAY1" },
        block: reverse,
      }),
    ).toEqual({ version: 1, requeued: false });
    expect(await jobsOf(action)).toEqual(["done"]);
    expect(await rowsOf(action)).toEqual({
      checks: ["1:valid:WAPIAAAAY1"],
      blocks: [{ v: 1, outcome: "reverse_charge", asOf, rates: RATES }],
    });
    expect(await withOrg(app, a.org, (tx) => readVatReceipt(tx, action))).toEqual({
      version: 1,
      block: reverse,
      asOf: new Date(asOf ?? ""),
      ratesSnapshotId: RATES,
    });
    // B's action is untouched, and B reads nothing of A.
    expect(await rowsOf(ofB)).toEqual({ checks: [], blocks: [] });
    expect(await withOrg(app, b.org, (tx) => readVatReceipt(tx, action))).toBeNull();
    const seen = await withOrg(app, b.org, async (tx) => ({
      checks: await queryRows(tx, sql`select 1 from vat_checks`),
      blocks: await queryRows(tx, sql`select 1 from vat_info_blocks`),
    }));
    expect(seen).toEqual({ checks: [], blocks: [] });
  });

  it("unavailable: version 1 is not_checked and the job comes back; a later answer is version 2 with the same as_of", async () => {
    const [a] = await pair();
    const action = await settle(a, "succeeded");
    const first = await claim(action);
    const later = new Date(Date.now() + HOUR);
    expect(
      await store(a, first, {
        check: { result: "unavailable" },
        block: notChecked,
        retryAfter: later,
      }),
    ).toEqual({ version: 1, requeued: true });
    expect(await jobsOf(action)).toEqual(["done", "queued"]);
    // Still unavailable: a second check row, no new version.
    const second = await claim(action, new Date(later.getTime() + 1000));
    expect(second.jobId).not.toBe(first.jobId);
    expect(
      await store(a, second, {
        check: { result: "unavailable" },
        block: notChecked,
        retryAfter: new Date(later.getTime() + HOUR),
      }),
    ).toEqual({ version: null, requeued: true });
    // VIES answers: version 2, the same as_of and rates snapshot, and no further job.
    const third = await claim(action, new Date(later.getTime() + 2 * HOUR));
    expect(await store(a, third, { check: { result: "valid" }, block: reverse })).toEqual({
      version: 2,
      requeued: false,
    });
    const got = await rowsOf(action);
    expect(got.checks).toEqual(["1:unavailable:-", "2:unavailable:-", "3:valid:-"]);
    expect(got.blocks.map((x) => `${String(x.v)}:${x.outcome}`)).toEqual([
      "1:not_checked",
      "2:reverse_charge",
    ]);
    expect(got.blocks[1]?.asOf).toBe(got.blocks[0]?.asOf);
    expect(await jobsOf(action)).toEqual(["done", "done", "done"]);
    expect(await withOrg(app, a.org, (tx) => readVatReceipt(tx, action))).toMatchObject({
      version: 2,
      block: reverse,
    });
    expect(await withOrg(app, a.org, (tx) => readVatJob(tx, action))).toMatchObject({
      latest: { version: 2, block: reverse },
      attempts: 3,
    });
  });

  it("no retry is queued past 48 hours after as_of", async () => {
    const [a] = await pair();
    const action = await settle(a, "succeeded");
    const job = await claim(action);
    expect(
      await store(a, job, {
        check: { result: "unavailable" },
        block: notChecked,
        retryAfter: new Date(Date.now() + 49 * HOUR),
      }),
    ).toEqual({ version: 1, requeued: false });
    expect(await jobsOf(action)).toEqual(["done"]);
  });

  it("a wrong token, a closed job, another tenant and a malformed block write nothing", async () => {
    const [a, b] = await pair();
    const action = await settle(a, "succeeded");
    const job = await claim(action);
    await expectDbError(
      store(a, { ...job, claimToken: crypto.randomUUID() }, { block: reverse }),
      /not a live vat\.info claim/,
    );
    await expectDbError(store(b, job, { block: reverse }), /not a live vat\.info claim/);
    await expectDbError(store(a, job, { block: [reverse] as never }), /block/);
    await expectDbError(
      store(a, job, { check: { result: "probably_valid" }, block: reverse }),
      /result|vat_checks/,
    );
    expect(await rowsOf(action)).toEqual({ checks: [], blocks: [] });
    expect(await jobsOf(action)).toEqual(["claimed"]);
    await store(a, job, { block: reverse });
    await expectDbError(store(a, job, { block: notChecked }), /not a live vat\.info claim/);
    expect((await rowsOf(action)).blocks).toHaveLength(1);
  });

  it("the runtime role writes neither table and queues no job of its own; rows are append-only", async () => {
    const [a] = await pair();
    const done = await settle(a, "succeeded");
    await store(a, await claim(done), { check: { result: "valid" }, block: reverse });
    const waiting = await propose(a, facts);
    const plain = await settle(a, "succeeded", null);
    await withOrg(app, a.org, async (tx) => {
      const sp = async (q: ReturnType<typeof sql>, pattern: RegExp) => {
        await expectDbError(
          tx.transaction((s) => s.execute(q)),
          pattern,
        );
      };
      await sp(
        sql`insert into vat_checks (id, org_id, action_id, attempt, result, checked_at)
            values (gen_random_uuid(), ${a.org}::uuid, ${done}::uuid, 9, 'valid', now())`,
        /permission denied/,
      );
      await sp(
        sql`insert into vat_info_blocks (action_id, version, org_id, block, as_of, rates_snapshot_id)
            values (${done}::uuid, 9, ${a.org}::uuid, '{}'::jsonb, now(), 'x')`,
        /permission denied/,
      );
      // A job of this kind exists only for a settled action with facts.
      for (const action of [waiting, plain])
        await sp(
          sql`insert into jobs (id, org_id, kind, action_id, run_after)
              values (gen_random_uuid(), ${a.org}::uuid, 'vat.info', ${action}::uuid, now())`,
          /vat\.info/,
        );
    });
    for (const table of ["vat_checks", "vat_info_blocks"]) {
      await expectDbError(
        pgx.admin.execute(sql.raw(`update ${table} set org_id = org_id`)),
        /append-only|append only/i,
      );
      await expectDbError(
        pgx.admin.execute(sql.raw(`delete from ${table}`)),
        /append-only|append only/i,
      );
      await expectDbError(
        pgx.admin.execute(sql.raw(`truncate ${table}`)),
        /append-only|append only|not allowed|never/i,
      );
    }
  });
});
