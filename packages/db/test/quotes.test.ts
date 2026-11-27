// Quotes: facts snapshot, quote, lifecycle, binding (brief 11, PR D1).
import type { PGlite } from "@electric-sql/pglite";
import { beforeEach, describe, expect, it } from "vitest";
import {
  type Db,
  bindQuote,
  expireQuotes,
  factsSnapshots,
  quoteBindings,
  quoteEvents,
  recordQuote,
  saveFactsSnapshot,
  taxQuoteOptions,
  voidQuote,
} from "../src/index.js";
import { createOrg } from "./fixtures.js";
import { freshPglite } from "./pglite.js";
import { IN_TIME, LATE, PAY_TO, storedQuoteInput, usdcPayment } from "./quote-fixtures.js";

let client: PGlite;
let db: Db;
let org: string;
beforeEach(async () => {
  ({ client, db } = await freshPglite());
  org = await createOrg(db, "A");
});

async function failure(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    const out: string[] = [];
    for (let e: unknown = err; e instanceof Error; e = e.cause) out.push(e.message);
    return out.join(" <- ");
  }
  return "succeeded";
}

const signed = (quote: Awaited<ReturnType<typeof storedQuoteInput>>) => ({
  quote,
  jws: "header.payload.sig",
  kid: "k1",
});
const states = async (quoteId: string) =>
  (await db.select().from(quoteEvents))
    .filter((e) => e.quoteId === quoteId)
    .sort((a, b) => a.seq - b.seq)
    .map((e) => e.state);

describe("facts snapshots", () => {
  it("the same content (in any key order) is stored once", async () => {
    const a = await saveFactsSnapshot(db, org, { b: 1, a: [1, "x"] });
    const b = await saveFactsSnapshot(db, org, { a: [1, "x"], b: 1 });
    expect([a.status, b.status]).toEqual(["created", "duplicate"]);
    expect(a.hash).toBe(b.hash);
    expect(await db.select().from(factsSnapshots)).toHaveLength(1);
  });
});

describe("recording a quote", () => {
  it("stores the quote, its options in canonical ids, and created → validated → issued", async () => {
    const q = await storedQuoteInput(db, org);
    expect((await recordQuote(db, org, signed(q))).status).toBe("created");
    expect((await recordQuote(db, org, signed(q))).status).toBe("duplicate");
    const [o] = await db.select().from(taxQuoteOptions);
    expect(o).toMatchObject({
      assetId: "eip155:8453/erc20:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
      payTo: "eip155:8453:0x209693bc6afc0c5328ba36faf03c514ef312287c",
      amountAtomic: 24_600n,
      netNum: 1n,
      netDen: 50n,
    });
    expect(await states(q.quote_id)).toEqual(["created", "validated", "issued"]);
  });

  it("the database refuses an option whose amount is not exactly net + tax", async () => {
    await recordQuote(db, org, signed(await storedQuoteInput(db, org)));
    expect(
      await failure(
        client.query(
          "insert into tax_quote_options (id, org_id, quote_id, option_index, scheme, network, asset_id, asset_decimals, pay_to, amount_atomic, net_num, net_den, tax_num, tax_den, taxable_base_num, taxable_base_den, tax_amount_num, tax_amount_den) select gen_random_uuid(), org_id, quote_id, 1, scheme, network, asset_id, asset_decimals, pay_to, amount_atomic + 1, net_num, net_den, tax_num, tax_den, taxable_base_num, taxable_base_den, tax_amount_num, tax_amount_den from tax_quote_options",
        ),
      ),
    ).toMatch(/tax_quote_options_amount_is_net_plus_tax/);
  });

  it("a quote needs a stored facts snapshot of its own org", async () => {
    const q = await storedQuoteInput(db, org, { facts_snapshot_hash: "b".repeat(64) });
    expect(await failure(recordQuote(db, org, signed(q)))).toMatch(
      /facts snapshot .* is not stored/,
    );
  });
});

describe("lifecycle transitions", () => {
  const event = (quoteId: string, state: string) =>
    db.insert(quoteEvents).values({ orgId: org, quoteId, state, occurredAt: IN_TIME });

  it.each([
    ["issued", "consumed", false],
    ["issued", "validated", false],
    ["issued", "voided", true],
    ["issued", "expired", true],
    ["issued", "bound", true],
  ])("%s → %s allowed: %s", async (_from, to, ok) => {
    const q = await storedQuoteInput(db, org);
    await recordQuote(db, org, signed(q));
    const r = await failure(event(q.quote_id, to));
    if (ok) expect(r).toBe("succeeded");
    else expect(r).toMatch(/is not allowed/);
  });

  it("final states are final; bound → consumed; created must come first", async () => {
    const q = await storedQuoteInput(db, org);
    await recordQuote(db, org, signed(q));
    await event(q.quote_id, "bound");
    await event(q.quote_id, "consumed");
    for (const s of ["bound", "voided", "expired", "issued"])
      expect(await failure(event(q.quote_id, s))).toMatch(/consumed → .* is not allowed/);
    expect(await states(q.quote_id)).toEqual([
      "created",
      "validated",
      "issued",
      "bound",
      "consumed",
    ]);
  });
});

describe("the first event (issue #160)", () => {
  it("a quote without events accepts only created first, whatever the state", async () => {
    const q = await storedQuoteInput(db, org);
    await recordQuote(db, org, signed(q));
    // A second quote row with no events yet: a copy of the first under a new quote id.
    const fresh = `${q.quote_id.slice(0, -12)}aaaaaaaaaaaa`;
    const event = (quoteId: string, state: string) =>
      db.insert(quoteEvents).values({ orgId: org, quoteId, state, occurredAt: IN_TIME });
    await client.query(
      `insert into tax_quotes
         select (jsonb_populate_record(null::tax_quotes,
                   to_jsonb(t) || jsonb_build_object('quote_id', $2::text, 'id', gen_random_uuid()))).*
         from tax_quotes t where t.quote_id = $1`,
      [q.quote_id, fresh],
    );
    for (const s of ["validated", "issued", "bound", "consumed", "expired", "voided"])
      expect(await failure(event(fresh, s))).toMatch(/\(none\) → .* is not allowed/);
    expect(await failure(event(fresh, "created"))).toBe("succeeded");
  });
});

describe("binding a quote that never reached issued (independent review of 0023)", () => {
  it("a quote with options but no events cannot be bound", async () => {
    const q = await storedQuoteInput(db, org);
    await recordQuote(db, org, signed(q));
    const fresh = `${q.quote_id.slice(0, -12)}bbbbbbbbbbbb`;
    const copy = (table: string) =>
      client.query(
        `insert into ${table}
           select (jsonb_populate_record(null::${table},
                     to_jsonb(t) || jsonb_build_object('quote_id', $2::text, 'id', gen_random_uuid()))).*
           from ${table} t where t.quote_id = $1`,
        [q.quote_id, fresh],
      );
    await copy("tax_quotes");
    await copy("tax_quote_options");
    const p = await usdcPayment(db, org, "p-fresh");
    expect(
      await failure(
        db.insert(quoteBindings).values({
          orgId: org,
          quoteId: fresh,
          optionIndex: 0,
          transactionId: p,
          result: "bound",
          checkedAt: IN_TIME,
        }),
      ),
    ).toMatch(/cannot be bound \(state \(none\)/);
  });
});

describe("binding", () => {
  it("binds once; the second payment on a single_use quote is already_bound", async () => {
    const q = await storedQuoteInput(db, org);
    await recordQuote(db, org, signed(q));
    const p1 = await usdcPayment(db, org, "p1");
    const p2 = await usdcPayment(db, org, "p2");
    const bind = (transactionId: string) =>
      bindQuote(db, {
        orgId: org,
        quoteId: q.quote_id,
        optionIndex: 0,
        transactionId,
        payTo: PAY_TO,
        now: IN_TIME,
      });
    expect(await bind(p1)).toBe("bound");
    expect(await bind(p2)).toBe("already_bound");
    expect((await db.select().from(quoteBindings)).map((b) => b.result)).toEqual([
      "bound",
      "already_bound",
    ]);
    expect(await states(q.quote_id)).toEqual(["created", "validated", "issued", "bound"]);
  });

  it("multi_use stops at max_uses", async () => {
    const q = await storedQuoteInput(db, org, { use_policy: "multi_use", max_uses: 2 });
    await recordQuote(db, org, signed(q));
    const out = [];
    for (const ref of ["a", "b", "c"]) {
      const p = await usdcPayment(db, org, ref);
      out.push(
        await bindQuote(db, {
          orgId: org,
          quoteId: q.quote_id,
          optionIndex: 0,
          transactionId: p,
          payTo: PAY_TO,
          now: IN_TIME,
        }),
      );
    }
    expect(out).toEqual(["bound", "bound", "already_bound"]);
  });

  it.each([
    ["expired", { now: LATE }, "expired"],
    ["amount", { amount: 24_601n }, "amount_mismatch"],
    [
      "pay_to",
      { payTo: "eip155:8453:0x0000000000000000000000000000000000000001" },
      "pay_to_mismatch",
    ],
    ["snapshot", { snapshot: "c".repeat(64) }, "snapshot_mismatch"],
  ] as const)("%s → %s", async (_l, over, expected) => {
    const q = await storedQuoteInput(db, org);
    await recordQuote(db, org, signed(q));
    const p = await usdcPayment(db, org, "p", "amount" in over ? over.amount : 24_600n);
    const r = await bindQuote(db, {
      orgId: org,
      quoteId: q.quote_id,
      optionIndex: 0,
      transactionId: p,
      payTo: "payTo" in over ? over.payTo : PAY_TO,
      now: "now" in over ? over.now : IN_TIME,
      ...("snapshot" in over ? { factsSnapshotHash: over.snapshot } : {}),
    });
    expect(r).toBe(expected);
    expect(await states(q.quote_id)).toEqual(["created", "validated", "issued"]);
  });

  it("asset_mismatch for a payment in another asset", async () => {
    const q = await storedQuoteInput(db, org);
    await recordQuote(db, org, signed(q));
    const { payment } = await import("./supply-fixtures.js");
    const p = await payment(db, org, "eur", 2n);
    expect(
      await bindQuote(db, {
        orgId: org,
        quoteId: q.quote_id,
        optionIndex: 0,
        transactionId: p,
        payTo: PAY_TO,
        now: IN_TIME,
      }),
    ).toBe("asset_mismatch");
  });

  it("the database refuses a second bound binding or a bind after expiry", async () => {
    const q = await storedQuoteInput(db, org);
    await recordQuote(db, org, signed(q));
    const p = await usdcPayment(db, org, "p");
    const row = {
      orgId: org,
      quoteId: q.quote_id,
      optionIndex: 0,
      transactionId: p,
      result: "bound",
    };
    expect(await failure(db.insert(quoteBindings).values({ ...row, checkedAt: LATE }))).toMatch(
      /cannot be bound/,
    );
    await bindQuote(db, {
      orgId: org,
      quoteId: q.quote_id,
      optionIndex: 0,
      transactionId: p,
      payTo: PAY_TO,
      now: IN_TIME,
    });
    expect(await failure(db.insert(quoteBindings).values({ ...row, checkedAt: IN_TIME }))).toMatch(
      /cannot be bound/,
    );
  });
});

describe("expiry and voiding", () => {
  it("expireQuotes marks only issued quotes past their expiry", async () => {
    const q1 = await storedQuoteInput(db, org);
    const q2 = await storedQuoteInput(db, org, { expires_at: "2027-03-04T11:00:00Z" });
    await recordQuote(db, org, signed(q1));
    await recordQuote(db, org, signed(q2));
    expect(await expireQuotes(db, org, LATE)).toEqual([q1.quote_id]);
    expect(await expireQuotes(db, org, LATE)).toEqual([]);
    expect((await states(q1.quote_id)).at(-1)).toBe("expired");
    // An expired quote stays expired, whatever clock a later bind uses.
    const p = await usdcPayment(db, org, "late");
    expect(
      await bindQuote(db, {
        orgId: org,
        quoteId: q1.quote_id,
        optionIndex: 0,
        transactionId: p,
        payTo: PAY_TO,
        now: IN_TIME,
      }),
    ).toBe("expired");
  });

  it("voidQuote ends the lifecycle", async () => {
    const q = await storedQuoteInput(db, org);
    await recordQuote(db, org, signed(q));
    await voidQuote(db, org, q.quote_id, "seller withdrew the offer", IN_TIME);
    expect(await failure(voidQuote(db, org, q.quote_id, "again", IN_TIME))).toMatch(
      /voided → voided is not allowed/,
    );
  });

  it("append-only (as owner)", async () => {
    const q = await storedQuoteInput(db, org);
    await recordQuote(db, org, signed(q));
    const p = await usdcPayment(db, org, "p");
    await bindQuote(db, {
      orgId: org,
      quoteId: q.quote_id,
      optionIndex: 0,
      transactionId: p,
      payTo: PAY_TO,
      now: IN_TIME,
    });
    for (const t of [
      "facts_snapshots",
      "tax_quotes",
      "tax_quote_options",
      "quote_events",
      "quote_bindings",
    ])
      for (const stmt of [`update ${t} set id = id`, `delete from ${t}`, `truncate ${t} cascade`])
        expect(await failure(client.query(stmt))).toMatch(/append-only/);
  });
});
