// REAL POSTGRES (ADR-009 §2.4b, F13-6): an amount counts in the current UTC day until its token is issued,
// then in the day of the token. Two tenants with the same wallets and limits.
import { createRegistry } from "@levyrail/actions-core";
import { x402PaymentAdapter } from "@levyrail/x402-payment";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  actions,
  decideApproval,
  issueExecutionTokenChecked,
  listWalletLimits,
  proposeGenericAction,
  readX402Receipt,
  setWalletLimit,
  withOrg,
} from "../src/index.js";
import { hex } from "./action-fixtures.js";
import { type DelegatedTenant, delegatedTenant, startDelegated } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const BASE = "eip155:8453";
const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const W1 = "0x1111111111111111111111111111111111111111";
const SHOP = "0x2222222222222222222222222222222222222222";
const registry = createRegistry([x402PaymentAdapter]);
const HOUR = 3_600_000;

describePg("a wallet's amount counts on the day it may be paid (real Postgres)", () => {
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
    const made = [
      await delegatedTenant(pgx, `XrA${k}`, 1_000_000n),
      await delegatedTenant(pgx, `XrB${k}`, 1_000_000n),
    ] as [DelegatedTenant, DelegatedTenant];
    for (const t of made)
      for (const wallet of [W1])
        await setWalletLimit(app, t.org, t.user, {
          network: BASE,
          asset: USDC,
          wallet,
          maxPerPayment: null,
          maxPerDay: 100n,
          maxPerMonth: 1000n,
          allowedRecipients: null,
        });
    return made;
  };
  const propose = (t: DelegatedTenant, amount: bigint, wallet: string) => {
    const now = new Date();
    return withOrg(app, t.org, (tx) =>
      proposeGenericAction(
        tx,
        { orgId: t.org, agentId: t.agent },
        {
          idempotencyKey: `pay-${String(++n)}`,
          type: "x402.payment",
          payload: {
            wallet,
            network: BASE,
            asset: USDC,
            pay_to: SHOP,
            amount: amount.toString(),
            resource: "https://api.example.com/v1/report",
          },
          estimate: { amount_micros: "10", currency: "USD" },
          expiresAt: new Date(now.getTime() + HOUR),
          maxExpiresAt: new Date(now.getTime() + 7 * 24 * HOUR),
          registry,
          refuseUnderKillSwitch: true,
          apiKeyId: t.keys[0],
        },
        now,
      ),
    );
  };
  interface Started {
    t: DelegatedTenant;
    action: string;
    tokenId: string;
    tokenHash: string;
  }
  /** Approves a payment and issues its token: the agent may pay. */
  const token = async (t: DelegatedTenant, action: string): Promise<Started> => {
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
    return { t, action, tokenId, tokenHash };
  };

  const TODAY = `(clock_timestamp() at time zone 'UTC')::date`;
  const LAST_MONTH = `(date_trunc('month', ${TODAY}::timestamp) - interval '1 day')::date`;
  /** As the owner: moves the day of a hold or of a token back. No runtime role can. */
  const backdate = (table: "wallet_spend" | "execution_tokens", action: string, day: string) =>
    pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      const col = table === "wallet_spend" ? "counted_day" : "wallet_day";
      await tx.execute(
        sql`update ${sql.identifier(table)} set ${sql.identifier(col)} = ${sql.raw(day)} where action_id = ${action}::uuid`,
      );
    });
  const held = async (t: DelegatedTenant, amount: bigint, day?: string) => {
    const { actionId } = await propose(t, amount, W1);
    if (day !== undefined) await backdate("wallet_spend", actionId, day);
    return actionId;
  };
  const refused = async (t: DelegatedTenant, amount: bigint) => {
    try {
      await propose(t, amount, W1);
    } catch (e) {
      const r = e as { limit?: string; held?: bigint };
      return [r.limit, r.held];
    }
    return "admitted";
  };
  const totals = async (t: DelegatedTenant) =>
    (await withOrg(app, t.org, (tx) => listWalletLimits(tx, t.org))).data[0]?.totals;
  const countedDay = async (t: DelegatedTenant, action: string) =>
    (await withOrg(app, t.org, (tx) => readX402Receipt(tx, action)))?.countedDay;
  const day = async (expr: string) =>
    (await queryRows<{ d: string }>(pgx.admin, sql`select (${sql.raw(expr)})::text as d`))[0]?.d;

  it("payments proposed on two days and paid on one do not pass that day's limit", async () => {
    for (const t of await pair()) {
      const old = await held(t, 60n, `${TODAY} - 1`);
      expect(await refused(t, 41n)).toEqual(["per_day", 60n]);
      const now = await held(t, 40n);
      // the day is full with what waits; starting both is never refused
      await token(t, old);
      await token(t, now);
      expect(await totals(t)).toMatchObject({ heldToday: 100n, spentToday: 0n });
      expect(await refused(t, 1n)).toEqual(["per_day", 100n]);
      expect(await countedDay(t, old)).toBe(await day(TODAY));
    }
  });

  it("with its token an amount stays in the token's day, also while its outcome is unknown", async () => {
    const [a, b] = await pair();
    const s = await held(a, 100n);
    await token(a, s);
    await backdate("execution_tokens", s, `${TODAY} - 1`);
    expect((await totals(a))?.heldToday).toBe(0n);
    expect(await countedDay(a, s)).toBe(await day(`${TODAY} - 1`));
    await held(a, 100n);
    expect(await refused(a, 1n)).toEqual(["per_day", 100n]);
    // B has the same wallet and limit, and nothing of A's in it.
    expect(await totals(b)).toMatchObject({ heldToday: 0n, heldThisMonth: 0n });
    expect(await refused(b, 100n)).toBe("admitted");
  });

  it("what waits from last month counts in this month, and is free again when it is rejected", async () => {
    for (const t of await pair()) {
      const old = await held(t, 70n, LAST_MONTH);
      expect(await totals(t)).toMatchObject({ heldToday: 70n, heldThisMonth: 70n });
      expect(await refused(t, 31n)).toEqual(["per_day", 70n]);
      const hash = (
        await queryRows<{ h: string }>(
          pgx.admin,
          sql`select snapshot_hash as h from actions where id = ${old}::uuid`,
        )
      )[0]?.h;
      await withOrg(app, t.org, (tx) =>
        decideApproval(
          tx,
          { orgId: t.org, userId: t.user },
          old,
          { decision: "reject", snapshotHash: hash ?? "" },
          new Date(),
        ),
      );
      expect(await totals(t)).toMatchObject({ heldToday: 0n, heldThisMonth: 0n });
      expect(await refused(t, 100n)).toBe("admitted");
    }
  });

  it("a token older than the migration has no day: its amount and its receipt keep the day of the hold", async () => {
    for (const t of await pair()) {
      const s = await held(t, 100n, `${TODAY} - 1`);
      await token(t, s);
      await backdate("execution_tokens", s, "null::date");
      expect(await countedDay(t, s)).toBe(await day(`${TODAY} - 1`));
      expect((await totals(t))?.heldToday).toBe(0n);
      expect(await refused(t, 100n)).toBe("admitted");
    }
  });

  it("the day is the database's: it is written for a payment only, and never changed", async () => {
    const [a] = await pair();
    const s = await held(a, 10n);
    await token(a, s);
    await expectDbError(
      pgx.admin.execute(
        sql`update execution_tokens set wallet_day = wallet_day - 1 where action_id = ${s}::uuid`,
      ),
      /only gains redeemed_at or revoked_at/,
    );
    const http = await startDelegated(app, a, a.keys[0]);
    expect(
      await queryRows(
        pgx.admin,
        sql`select wallet_day from execution_tokens where action_id = ${http.action}::uuid`,
      ),
    ).toEqual([{ wallet_day: null }]);
  });
});
