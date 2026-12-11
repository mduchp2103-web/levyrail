// REAL POSTGRES: the worker runs the `vat.info` job (ADR-012 §2.4, docs/debut/f7-vat-spec.md §6,
// §7 item 8). Two tenants (A, B) per case, one site each; VIES is a fake client, never the
// network. A retry is queued 15 minutes or more ahead of the worker's clock; a case that runs it
// moves the worker's clock 2 hours on (well inside the 48 hours after `as_of`).
import { createRegistry, httpRequestAdapter } from "@levyrail/actions-core";
import {
  type Db,
  actions,
  decideApproval,
  issueExecutionTokenChecked,
  proposeGenericAction,
  reportExecutionResult,
  withOrg,
} from "@levyrail/db";
import type { ViesClient, ViesRequest } from "@levyrail/taxid";
import { RATES, type RatesSnapshot } from "@levyrail/vat-info";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { type WorkerDeps, kindsFor, tick } from "../src/index.js";
import { hex } from "../../../packages/db/test/action-fixtures.js";
import {
  type DelegatedTenant,
  delegatedTenant,
} from "../../../packages/db/test/delegated-fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import { MemoryCms } from "./cms.js";

const registry = createRegistry([httpRequestAdapter]);
const HOUR = 3_600_000;
const VAT_NUMBER = "123456789";
/** Rows 4 to 7: a business in another State with a VAT number, so VIES is asked. */
const crossBorder = {
  supply_kind: "electronic_service",
  supplier_country: "PL",
  customer_country: "DE",
  customer_territory: "mainland",
  single_establishment: true,
  customer_kind: "business",
  customer_vat_id: `DE${VAT_NUMBER}`,
  net_amount: "100000000",
  currency: "EUR",
} as const;
/** Domestic: VIES is never asked. */
const domestic = { ...crossBorder, customer_country: "PL", customer_vat_id: "PL5260250995" };

/** A fake VIES: answers from a queue of words (`throw` = a network error) and keeps the questions. */
function fakeVies(...answers: ("valid" | "invalid" | "unavailable" | "throw")[]) {
  const asked: ViesRequest[] = [];
  const client: ViesClient = {
    check(r) {
      asked.push(r);
      const a = answers.shift() ?? "unavailable";
      if (a === "throw") return Promise.reject(new Error(`socket hang up ${r.vatNumber}`));
      if (a === "unavailable")
        return Promise.resolve({
          httpStatus: 200,
          body: { actionSucceed: false, errorWrappers: [{ error: "MS_UNAVAILABLE" }] },
        });
      return Promise.resolve({
        httpStatus: 200,
        body: { valid: a === "valid", countryCode: r.countryCode, vatNumber: r.vatNumber },
      });
    },
  };
  return { client, asked };
}

describePg("the vat.info job in the worker (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let n = 0;
  /** A table retrieved on the settlement day: fresh whatever the date the suite runs on. */
  let fresh: RatesSnapshot;
  const memory = new MemoryCms();
  const lines: string[] = [];
  /** How far the worker's clock is ahead of the real one. */
  let ahead = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    const [d] = await queryRows<{ d: string }>(
      pgx.admin,
      sql`select (now() at time zone 'UTC')::date::text as d`,
    );
    fresh = { ...RATES, retrievedOn: d?.d ?? "" };
  });
  afterAll(async () => {
    await pgx.close();
  });
  /** Everything the process printed during a case: never a VAT number or a VIES reply. */
  let printed: string[] = [];
  beforeEach(() => {
    ahead = 0; // each case settles its actions now: its worker clock starts at the real time
    printed = [];
    for (const m of ["log", "warn", "error"] as const)
      vi.spyOn(console, m).mockImplementation((...a: unknown[]) => {
        printed.push(a.map(String).join(" "));
      });
  });
  afterEach(() => {
    expect(printed.join("\n")).not.toContain(VAT_NUMBER);
    expect(lines.join("\n")).not.toContain(VAT_NUMBER);
    vi.restoreAllMocks();
  });

  const deps = (vies: ViesClient, rates: RatesSnapshot = fresh): WorkerDeps => ({
    db: app,
    reader: memory,
    writer: memory,
    now: () => new Date(Date.now() + ahead),
    vat: { vies, rates, log: (l) => lines.push(l) },
  });
  const pair = async (): Promise<[DelegatedTenant, DelegatedTenant]> => {
    const k = String(++n);
    return [
      await delegatedTenant(pgx, `VjA${k}`, 1_000_000n),
      await delegatedTenant(pgx, `VjB${k}`, 1_000_000n),
    ];
  };
  /** Proposed with `vat`, approved, token issued, reported succeeded: settled, job queued. */
  const settle = async (t: DelegatedTenant, vat: Record<string, unknown>) => {
    const now = new Date();
    const { actionId: action } = await withOrg(app, t.org, (tx) =>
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
          vat: vat as never,
        },
        now,
      ),
    );
    await withOrg(app, t.org, async (tx) => {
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
        outcome: "succeeded",
        externalActionId: null,
        cost: { state: "unknown" },
        idempotencyKey: `report:${action}`,
        fingerprint: hex(`body:${action}`),
      }),
    );
    return action;
  };
  /** Runs every due job this worker claims; the results of the `vat.info` jobs by action. */
  const run = async (d: WorkerDeps) => {
    const out = await tick(d, 60, 50);
    return new Map(
      out.filter((o) => o.job.kind === "vat.info").map((o) => [o.job.actionId, o.result]),
    );
  };
  /** Moves the worker's clock past the back-off of a queued retry. */
  const later = () => {
    ahead += 2 * HOUR;
  };
  const stateOf = async (action: string) => ({
    jobs: (
      await queryRows<{ status: string }>(
        pgx.admin,
        sql`select status from jobs where action_id = ${action}::uuid and kind = 'vat.info'
            order by created_at, id`,
      )
    ).map((j) => j.status),
    checks: (
      await queryRows<{ result: string; org_id: string }>(
        pgx.admin,
        sql`select result, org_id from vat_checks where action_id = ${action}::uuid order by attempt`,
      )
    ).map((c) => `${c.result}@${c.org_id}`),
    blocks: await queryRows<{
      version: number;
      org_id: string;
      as_of: string;
      rates: string;
      block: Record<string, unknown>;
    }>(
      pgx.admin,
      sql`select version, org_id, as_of::text, rates_snapshot_id as rates, block
            from vat_info_blocks where action_id = ${action}::uuid order by version`,
    ),
  });

  it("is claimed only by a worker that has VIES and the rates table", () => {
    const d = deps(fakeVies().client);
    expect(kindsFor(d)).toContain("vat.info");
    expect(kindsFor({ db: app, reader: memory, writer: memory, now: d.now })).not.toContain(
      "vat.info",
    );
  });

  it("stores version 1 for each tenant: domestic without VIES, cross-border with VIES valid", async () => {
    const [a, b] = await pair();
    const actA = await settle(a, domestic);
    const actB = await settle(b, crossBorder);
    const vies = fakeVies("valid");
    const r = await run(deps(vies.client));
    expect(r.get(actA)).toBe("stored");
    expect(r.get(actB)).toBe("stored");
    expect(vies.asked).toEqual([{ countryCode: "DE", vatNumber: VAT_NUMBER }]);

    const sa = await stateOf(actA);
    expect(sa.jobs).toEqual(["done"]);
    expect(sa.checks).toEqual([]);
    expect(
      sa.blocks.map((x) => [x.version, x.org_id, x.block["outcome"], x.block["vies"]]),
    ).toEqual([[1, a.org, "domestic", null]]);
    const sb = await stateOf(actB);
    expect(sb.checks).toEqual([`valid@${b.org}`]);
    expect(sb.blocks).toHaveLength(1);
    const [vb] = sb.blocks;
    expect(vb?.org_id).toBe(b.org);
    expect(vb?.rates).toBe(RATES.id);
    expect(vb?.block["outcome"]).toBe("reverse_charge");
    // The row holds version and as_of; the stored block does not (receipt-json adds them).
    expect(vb?.block).not.toHaveProperty("version");
    expect(vb?.block).not.toHaveProperty("as_of");
    // Tenant A's org sees nothing of B's action.
    const seen = await withOrg(app, a.org, (tx) =>
      queryRows<{ c: number }>(
        tx,
        sql`select count(*)::int as c from vat_info_blocks where action_id = ${actB}::uuid`,
      ),
    );
    expect(seen[0]?.c).toBe(0);
  });

  it("unavailable: not_checked at once and a retry; the same answer again stores no version; valid stores version 2 with the same as_of", async () => {
    const [a, b] = await pair();
    const actA = await settle(a, crossBorder);
    const actB = await settle(b, domestic);
    const vies = fakeVies("throw", "unavailable", "valid");

    const r1 = await run(deps(vies.client));
    expect(r1.get(actA)).toBe("stored_requeued");
    expect(r1.get(actB)).toBe("stored");
    const s1 = await stateOf(actA);
    expect(s1.jobs).toEqual(["done", "queued"]);
    expect(s1.blocks.map((x) => x.block["outcome"])).toEqual(["not_checked"]);

    later();
    const r2 = await run(deps(vies.client));
    expect(r2.get(actA)).toBe("unchanged_requeued");
    const s2 = await stateOf(actA);
    expect(s2.checks).toEqual([`unavailable@${a.org}`, `unavailable@${a.org}`]);
    expect(s2.blocks).toHaveLength(1);

    later();
    const r3 = await run(deps(vies.client));
    expect(r3.get(actA)).toBe("stored");
    const s3 = await stateOf(actA);
    expect(s3.jobs).toEqual(["done", "done", "done"]);
    expect(s3.blocks.map((x) => [x.version, x.block["outcome"]])).toEqual([
      [1, "not_checked"],
      [2, "reverse_charge"],
    ]);
    expect(s3.blocks[1]?.as_of).toBe(s3.blocks[0]?.as_of);
    expect(s3.blocks[1]?.rates).toBe(s3.blocks[0]?.rates);
    // Tenant B's domestic action was never retried and never touched VIES.
    expect((await stateOf(actB)).blocks).toHaveLength(1);
    expect(vies.asked).toHaveLength(3);
    // ADR-012 §2.4: the unchanged answer kept the time of version 1; each try has its own row.
    const times = await queryRows<{ t: string }>(
      pgx.admin,
      sql`select checked_at as t from vat_checks where action_id = ${actA}::uuid order by attempt`,
    );
    const v1 = s2.blocks[0]?.block["vies"] as { checked_at: string } | null;
    expect(v1?.checked_at).toBe(new Date(times[0]?.t ?? "").toISOString());
    expect(new Date(times[1]?.t ?? "").getTime()).toBeGreaterThan(Date.parse(v1?.checked_at ?? ""));
  });

  it("as_of is the settlement, never the worker's clock: a retry a day later decides as of the settlement", async () => {
    const [a, b] = await pair();
    const actA = await settle(a, crossBorder);
    const actB = await settle(b, crossBorder);
    // Retrieved 120 days before the settlement day: still fresh at as_of, stale a day later.
    const edge = {
      ...fresh,
      retrievedOn: new Date(Date.parse(fresh.retrievedOn) - 120 * 24 * HOUR)
        .toISOString()
        .slice(0, 10),
    };
    const settledBy = Date.now();
    const r1 = await run(deps(fakeVies("unavailable", "unavailable").client, edge));
    expect([r1.get(actA), r1.get(actB)]).toEqual(["stored_requeued", "stored_requeued"]);
    ahead += 24 * HOUR;
    const r2 = await run(deps(fakeVies("unavailable", "valid").client, edge));
    for (const [act, t] of [
      [actA, a],
      [actB, b],
    ] as const) {
      const s = await stateOf(act);
      expect(s.blocks.every((x) => x.org_id === t.org)).toBe(true);
      expect(s.blocks.map((x) => x.block["outcome"])).not.toContain("needs_review");
      expect(new Set(s.blocks.map((x) => x.as_of)).size).toBe(1);
      expect(Date.parse(s.blocks[0]?.as_of ?? "")).toBeLessThanOrEqual(settledBy);
    }
    // The same answer a day later is the same block: no new version.
    expect(r2.get(actA)).toBe("unchanged_requeued");
    expect((await stateOf(actA)).blocks).toHaveLength(1);
    expect(r2.get(actB)).toBe("stored");
    expect((await stateOf(actB)).blocks.map((x) => x.block["outcome"])).toEqual([
      "not_checked",
      "reverse_charge",
    ]);
  });

  it("a stale table: needs_review, VIES not asked, one log line with a fixed code", async () => {
    const [a, b] = await pair();
    const actA = await settle(a, crossBorder);
    const actB = await settle(b, crossBorder);
    const vies = fakeVies("valid", "valid");
    const stale = { ...RATES, retrievedOn: "2020-01-01" };
    const before = lines.length;
    const r = await run(deps(vies.client, stale));
    expect([r.get(actA), r.get(actB)]).toEqual(["stored", "stored"]);
    expect(vies.asked).toEqual([]);
    for (const [act, t] of [
      [actA, a],
      [actB, b],
    ] as const) {
      const s = await stateOf(act);
      expect(s.checks).toEqual([]);
      expect(s.blocks.map((x) => [x.org_id, x.block["outcome"], x.block["reason"]])).toEqual([
        [t.org, "needs_review", "rates_table_stale"],
      ]);
    }
    expect(lines.slice(before)).toEqual([
      "worker vat.info: vat_rates_stale",
      "worker vat.info: vat_rates_stale",
    ]);
  });

  it("a retry under another rates table ends the job: no VIES question, no new check, the block stays", async () => {
    const [a, b] = await pair();
    const actA = await settle(a, crossBorder);
    const actB = await settle(b, domestic);
    expect((await run(deps(fakeVies("unavailable").client))).get(actA)).toBe("stored_requeued");
    later();
    const vies = fakeVies("valid");
    const other = { ...fresh, id: "f".repeat(64) };
    const before = lines.length;
    expect((await run(deps(vies.client, other))).get(actA)).toBe("rates_changed");
    expect(vies.asked).toEqual([]);
    const s = await stateOf(actA);
    expect(s.jobs).toEqual(["done", "cancelled"]);
    expect(s.checks).toEqual([`unavailable@${a.org}`]);
    expect(s.blocks.map((x) => x.block["outcome"])).toEqual(["not_checked"]);
    expect(lines.slice(before)).toEqual(["worker vat.info: vat_rates_changed"]);
    expect((await stateOf(actB)).blocks.map((x) => x.org_id)).toEqual([b.org]);
  });

  it("a block the contract refuses ends the job: nothing stored, one log line, not claimed again", async () => {
    const [a, b] = await pair();
    const actA = await settle(a, domestic);
    const actB = await settle(b, domestic);
    // A table whose rate is not a decimal: the block cannot be made.
    const broken = {
      ...fresh,
      rate: () => ({ iso: "PL", standard: "abc", situationOn: "2026-01-01" }),
    };
    const before = lines.length;
    const r = await run(deps(fakeVies().client, broken));
    expect([r.get(actA), r.get(actB)]).toEqual(["invalid", "invalid"]);
    for (const act of [actA, actB]) {
      const s = await stateOf(act);
      expect(s.jobs).toEqual(["cancelled"]);
      expect(s.blocks).toEqual([]);
    }
    expect(lines.slice(before)).toEqual([
      "worker vat.info: vat_block_invalid",
      "worker vat.info: vat_block_invalid",
    ]);
    later();
    expect((await run(deps(fakeVies().client))).size).toBe(0);
  });

  it("a retry that runs more than 48 hours after as_of asks nothing and ends", async () => {
    const [a, b] = await pair();
    const actA = await settle(a, crossBorder);
    const actB = await settle(b, crossBorder);
    const r1 = await run(deps(fakeVies("unavailable", "unavailable").client));
    expect([r1.get(actA), r1.get(actB)]).toEqual(["stored_requeued", "stored_requeued"]);
    ahead += 49 * HOUR;
    const vies = fakeVies("valid", "valid");
    const r2 = await run(deps(vies.client));
    expect([r2.get(actA), r2.get(actB)]).toEqual(["window_over", "window_over"]);
    expect(vies.asked).toEqual([]);
    for (const [act, t] of [
      [actA, a],
      [actB, b],
    ] as const) {
      const s = await stateOf(act);
      expect(s.jobs).toEqual(["done", "cancelled"]);
      expect(s.checks).toEqual([`unavailable@${t.org}`]);
      expect(s.blocks.map((x) => x.block["outcome"])).toEqual(["not_checked"]);
    }
  });
});
