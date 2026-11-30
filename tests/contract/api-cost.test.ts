// LEV-014: the cost of an action as a receipt shows it (docs/api-spec-v1.md §3.2 rule 3, §4.9;
// ADR-004 §1, ADR-004b §4, ADR-007 §2.6). Estimated, reserved, metered and reconciled cost are
// four values, and a pending amount is never "0" (hard rule 7). Every negative case changes one
// part of a valid example, so it can only fail for the reason its name gives.
import {
  CostLineV1,
  CostTotalV1,
  CostV1,
  MoneyAmountV1,
} from "../../packages/contracts/src/api/index.js";
import { describe, expect, it } from "vitest";
import { loadSpec, specTable } from "./doc.js";

const ID = "01900000-0000-7000-8000-000000000000";

interface Parser {
  safeParse(value: unknown): { success: boolean };
}
const ok = (schema: Parser, value: unknown) => schema.safeParse(value).success;
const without = (o: object, field: string) =>
  Object.fromEntries(Object.entries(o).filter(([k]) => k !== field));

const known = (amount_micros: string, basis: string, extra: object = {}) => ({
  state: "known",
  amount_micros,
  basis,
  ...extra,
});
const pending = { state: "pending", reserved_micros: "250000" };
const bare = { state: "pending" };
const na = (note: string) => ({ state: "not_applicable", note });
const third = { num: "1", den: "3" };

/** A generation line once the provider has reported usage: Levyrail's own measurement. */
const generation = {
  kind: "generation",
  operation_id: ID,
  cost_status: "METERED",
  amount: known("8341", "provider_usage"),
  estimated: known("250000", "server_cap"),
  reserved: na("settled"),
  metered: known("8341", "provider_usage"),
  reconciled: na("no_billing_source"),
};
/** A delegated action once the customer has reported its cost (ADR-007 §2.6). */
const action = {
  ...generation,
  kind: "action",
  amount: known("8341", "customer_reported"),
  estimated: known("250000", "customer_estimate"),
  metered: known("8341", "customer_reported"),
};
const waiting = {
  ...action,
  cost_status: "PENDING",
  amount: pending,
  reserved: known("250000", "customer_estimate"),
  metered: bare,
};
const publish = {
  kind: "publish",
  operation_id: null,
  cost_status: "NOT_APPLICABLE",
  amount: na("no_per_publish_fee"),
};

describe("a money amount", () => {
  const amount = (over: unknown) => ok(MoneyAmountV1, over);

  it("is known with a basis, pending with no amount, or not applicable with a note", () => {
    expect(amount(known("8341", "provider_usage"))).toBe(true);
    expect(amount(known("0", "customer_reported"))).toBe(true);
    expect(amount(pending)).toBe(true);
    expect(amount(bare)).toBe(true);
    expect(amount(na("no_per_publish_fee"))).toBe(true);
  });

  it("never lets a pending amount read as zero: it has no amount at all", () => {
    expect(amount({ state: "pending", amount_micros: "0" })).toBe(false);
    expect(amount({ state: "pending", known_micros: "0" })).toBe(false);
    expect(amount({ state: "known", basis: "provider_usage" })).toBe(false);
    expect(amount({ state: "known", amount_micros: "1" })).toBe(false); // a figure names its basis
    expect(amount({ state: "unknown" })).toBe(false);
    expect(amount({})).toBe(false);
  });

  it("holds a known amount as a canonical non-negative string, never a number", () => {
    for (const bad of [8341, 8341.5, "-1", "-0", "00", "0123", "1e3", "0.5", " 1", "1\n", "", null])
      expect(amount(known(bad as string, "provider_usage")), String(bad)).toBe(false);
    expect(amount(known("9".repeat(40), "provider_usage"))).toBe(true); // no digit bound in an answer
    expect(amount({ state: "pending", reserved_micros: 250000 })).toBe(false);
    expect(amount({ state: "pending", reserved_micros: "-5" })).toBe(false);
  });

  it("takes a basis and a note as labels (open sets), and a level as a bounded token", () => {
    const labels = [
      "server_cap",
      "customer_estimate",
      "customer_reported",
      "provider_billing",
      "fx_ecb",
    ];
    for (const good of labels) expect(amount(known("1", good)), good).toBe(true);
    for (const bad of ["", "Server_Cap", "a b", "1x", "x".repeat(65), null])
      expect(amount(known("1", bad as string)), String(bad)).toBe(false);
    expect(amount(na("Not applicable"))).toBe(false);
    // the database stores the level as free text, so a hyphen or a dot is legal there
    for (const good of ["project_period", "project-period", "org.month", "P1"])
      expect(amount(known("1", "provider_billing", { level: good })), good).toBe(true);
    for (const bad of ["", " x", "a b", "-x", "x".repeat(65), "a\nb"])
      expect(amount(known("1", "provider_billing", { level: bad })), JSON.stringify(bad)).toBe(
        false,
      );
  });

  it("states a fractional amount exactly: reduced, with the amount rounded up from it", () => {
    expect(amount(known("1", "provider_usage", { exact: third }))).toBe(true); // ceil(1/3)
    expect(amount(known("4", "provider_usage", { exact: { num: "10", den: "3" } }))).toBe(true);
    expect(amount(known("1", "provider_usage", { exact: { num: "2", den: "3" } }))).toBe(true);
    const bad: [string, object][] = [
      ["0", third], // rounded down: understates
      ["999", third], // not the ceiling
      ["1", { num: "10", den: "3" }], // 3.33 rounded to 1: understates
      ["1", { num: "2", den: "6" }], // not reduced
      ["5", { num: "5", den: "1" }], // an integer is not written as a fraction
      ["0", { num: "0", den: "3" }],
      ["0", { num: "-1", den: "3" }], // a negative fraction whose truncated ceiling is 0
      ["0", { num: "-2", den: "3" }],
      ["1", { num: "1", den: "0" }],
      ["1", { num: "1", den: "03" }],
      ["1", { num: "-1", den: "3" }],
      ["1", { num: 1, den: "3" }],
      ["1", { num: "1" }],
      ["1", { ...third, extra: 1 }],
    ];
    for (const [micros, exact] of bad)
      expect(
        amount(known(micros, "provider_usage", { exact })),
        JSON.stringify([micros, exact]),
      ).toBe(false);
  });

  it("bounds the two numbers of a line's exact value to 19 digits, as the database's bigint", () => {
    // consecutive numbers are coprime, and (n - 1) / n rounds up to 1
    const at = (digits: number) => ({
      num: "9".repeat(digits - 1) + "8",
      den: "9".repeat(digits),
    });
    expect(amount(known("1", "provider_usage", { exact: at(19) }))).toBe(true);
    expect(amount(known("1", "provider_usage", { exact: at(20) }))).toBe(false);
    // 10^18 / 3 and 10^19 / 3 are valid fractions in lowest terms: only the numerator's length differs
    const bigNum = (num: string, micros: string) =>
      known(micros, "provider_usage", { exact: { num, den: "3" } });
    expect(amount(bigNum("1" + "0".repeat(18), "333333333333333334"))).toBe(true);
    expect(amount(bigNum("1" + "0".repeat(19), "3333333333333333334"))).toBe(false);
    expect(amount(bigNum("01", "1"))).toBe(false); // canonical: no leading zero
    expect(amount(known("1", "provider_usage", { exact: { num: "1", den: "9".repeat(20) } }))).toBe(
      false,
    );
  });

  it("is strict at every level and names no tenant", () => {
    for (const field of ["org_id", "agent_id", "extra"]) {
      expect(amount({ ...known("1", "provider_usage"), [field]: ID }), field).toBe(false);
      expect(amount({ ...pending, [field]: ID }), field).toBe(false);
      expect(amount({ ...na("x"), [field]: ID }), field).toBe(false);
    }
  });
});

describe("a cost line", () => {
  const gen = (over: object) => ok(CostLineV1, { ...generation, ...over });
  const act = (over: object) => ok(CostLineV1, { ...action, ...over });

  it("accepts a generation line, an action line, a waiting one and a publish line", () => {
    for (const l of [generation, action, waiting, publish])
      expect(ok(CostLineV1, l), l.kind).toBe(true);
  });

  it("needs kind, operation_id, cost_status and amount; the four values are optional", () => {
    // (a METERED line must show the metered value its amount is: tested below)
    for (const field of ["estimated", "reserved", "reconciled"])
      expect(ok(CostLineV1, without(generation, field)), `without ${field}`).toBe(true);
    for (const field of ["kind", "operation_id", "cost_status", "amount"])
      expect(ok(CostLineV1, without(generation, field)), `without ${field}`).toBe(false);
  });

  it("takes a cost status from the six of the cost axis, and a kind as an open label", () => {
    for (const bad of ["pending", "SETTLED", "", null])
      expect(gen({ cost_status: bad }), String(bad)).toBe(false);
    // (`action` has its own rules below, so it is checked with an action line)
    for (const good of ["generation", "refund", "x"]) expect(gen({ kind: good }), good).toBe(true);
    expect(act({ kind: "action" })).toBe(true);
    for (const bad of ["Action", "", "a b", "x".repeat(65)])
      expect(gen({ kind: bad }), bad).toBe(false);
    expect(gen({ operation_id: "not-a-uuid" })).toBe(false);
  });

  // ADR-004b §4: `amount` is the best known value (reconciled, else metered, "pending while
  // neither"), and each status says what the four values can be. Hard rule 7: pending is never 0.
  const row = (status: string, over: object) => ({ ...generation, cost_status: status, ...over });
  const hold = known("250000", "server_cap");
  const reserved = { amount: pending, reserved: hold, metered: bare, reconciled: na("later") };
  const level = { level: "project_period" };
  const reconciled = {
    amount: known("8341", "provider_billing", level),
    reconciled: known("8341", "provider_billing", level),
  };

  it("shows a known amount only once something is metered or reconciled", () => {
    // The shape of a valid line for each status.
    expect(ok(CostLineV1, row("RESERVED", reserved))).toBe(true);
    expect(ok(CostLineV1, row("PENDING", reserved))).toBe(true);
    expect(ok(CostLineV1, row("METERED", {}))).toBe(true);
    expect(ok(CostLineV1, row("RECONCILED", reconciled))).toBe(true);
    expect(
      ok(
        CostLineV1,
        row("RELEASED", { amount: known("0", "server_cap"), metered: na("released") }),
      ),
    ).toBe(true);
    expect(ok(CostLineV1, publish)).toBe(true);
    // An open hold is pending, not a known 0 and not "not applicable".
    for (const status of ["RESERVED", "PENDING"]) {
      const known0 = row(status, { ...reserved, amount: known("0", "server_cap") });
      expect(ok(CostLineV1, known0), `${status} known`).toBe(false);
      expect(ok(CostLineV1, row(status, { ...reserved, amount: na("x") })), `${status} n/a`).toBe(
        false,
      );
    }
    // A metered or reconciled line has a known amount, never a pending one.
    expect(ok(CostLineV1, row("METERED", { amount: pending }))).toBe(false);
    expect(ok(CostLineV1, row("METERED", { amount: na("x") }))).toBe(false);
    expect(ok(CostLineV1, row("RECONCILED", { ...reconciled, amount: pending }))).toBe(false);
    expect(ok(CostLineV1, row("RECONCILED", { ...reconciled, amount: na("x") }))).toBe(false);
    // A line with nothing applicable is not applicable; a released hold is settled, not pending.
    expect(ok(CostLineV1, { ...publish, amount: known("5", "provider_usage") })).toBe(false);
    expect(ok(CostLineV1, { ...publish, amount: pending })).toBe(false);
    expect(ok(CostLineV1, row("RELEASED", { amount: pending }))).toBe(false);
    expect(
      ok(CostLineV1, row("RELEASED", { amount: na("released"), metered: na("released") })),
    ).toBe(true);
  });

  it("gives the four values the state their status allows", () => {
    // estimated is the operation's cap or the customer's figure: always known
    expect(gen({ estimated: pending })).toBe(false);
    expect(gen({ estimated: na("x") })).toBe(false);
    // reserved: the hold while open, not applicable once metered or released
    expect(ok(CostLineV1, row("RESERVED", { ...reserved, reserved: na("x") }))).toBe(false);
    expect(ok(CostLineV1, row("RESERVED", { ...reserved, reserved: pending }))).toBe(false); // one spelling
    expect(ok(CostLineV1, row("RESERVED", { ...reserved, reserved: hold }))).toBe(true);
    expect(gen({ reserved: pending })).toBe(false);
    expect(gen({ reserved: known("1", "server_cap") })).toBe(false);
    // metered: pending until metered, then known
    expect(
      ok(CostLineV1, row("PENDING", { ...reserved, metered: known("1", "provider_usage") })),
    ).toBe(false);
    expect(gen({ metered: bare })).toBe(false);
    expect(gen({ metered: na("x") })).toBe(false);
    // reconciled: known only on a reconciled line
    expect(gen({ reconciled: known("8341", "provider_billing") })).toBe(false);
    expect(gen({ reconciled: bare })).toBe(true); // billing still to come
    expect(ok(CostLineV1, row("RECONCILED", { ...reconciled, reconciled: pending }))).toBe(false);
    expect(ok(CostLineV1, row("RECONCILED", { ...reconciled, reconciled: na("x") }))).toBe(false);
  });

  // What each status lets each value be: p pending, k known, n not applicable. The table is read
  // from spec §4.9, so the spec and the schema cannot drift apart. Every cell is tried with each
  // of the three states, on a line that is valid in every other respect.
  it("gives each value, in each status, exactly the states of the table in the spec", () => {
    const K = known("8341", "provider_usage"); // a measurement
    const E = known("250000", "server_cap"); // the cap, which is also the hold
    const R = known("8341", "provider_billing", { level: "project_period" }); // a reconciled amount
    const open = { amount: bare, estimated: E, reserved: E, metered: bare, reconciled: na("x") };
    const base: Record<string, object> = {
      NOT_APPLICABLE: { amount: na("x") },
      RESERVED: open,
      PENDING: open,
      METERED: { amount: K, estimated: E, reserved: na("x"), metered: K, reconciled: na("x") },
      RECONCILED: { amount: R, estimated: E, reserved: na("x"), metered: K, reconciled: R },
      RELEASED: {
        amount: na("x"),
        estimated: E,
        reserved: na("x"),
        metered: na("x"),
        reconciled: na("x"),
      },
    };
    const slots = ["amount", "estimated", "reserved", "metered", "reconciled"];
    const rows = specTable(loadSpec(), "### 4.9 Additions to the status and the receipt").filter(
      (cells) => /^`[A-Z_]+`$/.test(cells[0] ?? "") && cells.length === slots.length + 1,
    );
    const table = Object.fromEntries(
      rows.map(([status, ...cells]) => [
        (status ?? "").replaceAll("`", ""),
        Object.fromEntries(
          slots.map((slot, i) => [
            slot,
            [...(cells[i] ?? "").matchAll(/`([pkn])`/g)].map((m) => m[1]).join(""),
          ]),
        ),
      ]),
    );
    expect(Object.keys(table).sort()).toEqual(Object.keys(base).sort());
    // the known sample of a slot is a figure that fits it: the cap for an estimate or a hold, the
    // billing figure for a reconciled value (and so for the amount of a reconciled line)
    const known1 = (status: string, slot: string) =>
      slot === "estimated" || slot === "reserved"
        ? E
        : slot === "reconciled" || (slot === "amount" && status === "RECONCILED")
          ? R
          : K;
    for (const [status, cells] of Object.entries(table)) {
      const sample = (slot: string): Record<string, object> => ({
        p: bare,
        k: known1(status, slot),
        n: na("x"),
      });
      const line = { kind: "generation", operation_id: ID, ...base[status], cost_status: status };
      expect(ok(CostLineV1, line), `${status} base`).toBe(true);
      for (const [slot, allowed] of Object.entries(cells)) {
        expect(allowed, `${status}.${slot} in the spec`).not.toBe("");
        for (const [code, value] of Object.entries(sample(slot)))
          expect(ok(CostLineV1, { ...line, [slot]: value }), `${status}.${slot} as ${code}`).toBe(
            allowed.includes(code),
          );
      }
    }
  });

  it("requires the metered value on a METERED line and the reconciled one on a RECONCILED line", () => {
    // `amount` is that value, so a line that omits it shows a figure nothing backs
    const metered = row("METERED", {});
    expect(ok(CostLineV1, without(metered, "metered"))).toBe(false);
    for (const amount of [known("510000", "server_cap"), known("1", "customer_estimate")])
      expect(ok(CostLineV1, { ...without(metered, "metered"), amount }), amount.basis).toBe(false);
    const rec = row("RECONCILED", reconciled);
    expect(ok(CostLineV1, without(rec, "reconciled"))).toBe(false);
    expect(ok(CostLineV1, { ...without(rec, "reconciled"), amount: generation.amount })).toBe(
      false,
    );
    // everything else stays optional
    expect(ok(CostLineV1, without(rec, "metered"))).toBe(true);
    for (const field of ["estimated", "reserved", "reconciled"])
      expect(ok(CostLineV1, without(metered, field)), field).toBe(true);
    // (an open line must still show its hold: see "says how much a line holds")
    for (const status of ["RESERVED", "PENDING"])
      for (const field of ["estimated", "metered", "reconciled"])
        expect(ok(CostLineV1, without(row(status, reserved), field)), `${status} ${field}`).toBe(
          true,
        );
  });

  it("spells an open hold one way: a known `reserved`, and the pending amount agrees with it", () => {
    const open = (over: object) => ok(CostLineV1, row("RESERVED", { ...reserved, ...over }));
    expect(open({})).toBe(true);
    expect(open({ amount: bare })).toBe(true);
    expect(open({ amount: { state: "pending", reserved_micros: "1" } })).toBe(false);
    expect(open({ amount: { state: "pending", reserved_micros: "250001" } })).toBe(false);
    expect(open({ reserved: undefined })).toBe(false); // the hold is shown, or the line is refused
    expect(open({ reserved: known("1", "server_cap") })).toBe(false); // amount says 250000
    // only `amount` can carry a held figure: no other value is money that is held
    expect(open({ metered: { state: "pending", reserved_micros: "250000" } })).toBe(false);
    expect(open({ reconciled: { state: "pending", reserved_micros: "250000" } })).toBe(false);
    expect(
      ok(CostLineV1, row("METERED", { reconciled: { state: "pending", reserved_micros: "1" } })),
    ).toBe(false);
  });

  it("puts a billing level on a reconciled amount only", () => {
    const lv = { level: "project_period" };
    expect(gen({ estimated: known("250000", "server_cap", lv) })).toBe(false);
    // (on a RECONCILED line `metered` is tied to no amount, so only the level rule can refuse it)
    expect(
      ok(
        CostLineV1,
        row("RECONCILED", { ...reconciled, metered: known("8341", "provider_usage", lv) }),
      ),
    ).toBe(false);
    expect(
      ok(
        CostLineV1,
        row("RECONCILED", { ...reconciled, metered: known("8341", "provider_usage") }),
      ),
    ).toBe(true);
    expect(
      ok(CostLineV1, row("RESERVED", { ...reserved, reserved: known("250000", "server_cap", lv) })),
    ).toBe(false);
    expect(
      ok(
        CostLineV1,
        row("RELEASED", { amount: known("0", "server_cap", lv), metered: na("released") }),
      ),
    ).toBe(false);
    expect(ok(CostLineV1, row("RECONCILED", reconciled))).toBe(true); // reconciled and amount
  });

  it("shows as `amount` the best known value: reconciled, else metered", () => {
    expect(gen({ amount: known("999", "provider_usage") })).toBe(false); // metered is 8341
    expect(gen({ amount: known("8341", "provider_billing") })).toBe(false); // same figure, other basis
    const rec = known("8000", "provider_billing", level);
    expect(ok(CostLineV1, row("RECONCILED", { amount: rec, reconciled: rec }))).toBe(true);
    // the reconciled value wins over the metered one
    const metered = known("8341", "provider_usage");
    expect(ok(CostLineV1, row("RECONCILED", { amount: metered, reconciled: rec }))).toBe(false);
    expect(ok(CostLineV1, row("RECONCILED", { amount: rec, reconciled: rec, metered }))).toBe(true);
    expect(
      ok(
        CostLineV1,
        row("RECONCILED", { amount: rec, reconciled: { ...rec, level: "other_level" } }),
      ),
    ).toBe(false);
    // the exact value is part of the figure: 4 is the ceiling of both 10/3 and 11/3
    const a = known("4", "provider_billing", { ...level, exact: { num: "10", den: "3" } });
    const b = known("4", "provider_billing", { ...level, exact: { num: "11", den: "3" } });
    expect(ok(CostLineV1, row("RECONCILED", { amount: a, reconciled: a }))).toBe(true);
    expect(ok(CostLineV1, row("RECONCILED", { amount: a, reconciled: b }))).toBe(false);
    expect(
      ok(
        CostLineV1,
        row("RECONCILED", { amount: known("4", "provider_billing", level), reconciled: a }),
      ),
    ).toBe(false);
    // and the denominator too: 7/4 and 7/5 both round up to 2
    const c = known("2", "provider_billing", { ...level, exact: { num: "7", den: "4" } });
    const d = known("2", "provider_billing", { ...level, exact: { num: "7", den: "5" } });
    expect(ok(CostLineV1, row("RECONCILED", { amount: c, reconciled: d }))).toBe(false);
  });

  it("holds an action line to its own labels: the customer's word and Levyrail's cap (rule 7)", () => {
    // reconciled: there is no billing source for a customer's action
    expect(act({ reconciled: known("8341", "customer_reported") })).toBe(false);
    const reconciledAction = {
      ...action,
      cost_status: "RECONCILED",
      reconciled: known("8341", "customer_reported"),
    };
    expect(ok(CostLineV1, reconciledAction)).toBe(false);
    expect(act({ reconciled: bare })).toBe(false);
    // and it is never a RECONCILED line, even when it omits the value that would show it
    expect(ok(CostLineV1, { ...without(action, "reconciled"), cost_status: "RECONCILED" })).toBe(
      false,
    );
    // metered is always `customer_reported`; estimated is the customer's figure or Levyrail's cap
    const wrong = [
      "server_cap",
      "customer_estimate",
      "provider_usage",
      "provider_billing",
      "provider_usage_estimate",
    ];
    for (const basis of wrong)
      expect(
        act({ metered: known("8341", basis), amount: known("8341", basis) }),
        `metered ${basis}`,
      ).toBe(false);
    for (const basis of ["customer_estimate", "server_cap"])
      expect(act({ estimated: known("1", basis) }), basis).toBe(true);
    for (const basis of [
      "customer_reported",
      "provider_usage",
      "provider_billing",
      "provider_usage_estimate",
    ])
      expect(act({ estimated: known("1", basis) }), `estimated ${basis}`).toBe(false);
    // no label that only a provider can write, anywhere
    for (const slot of ["amount", "estimated", "metered"])
      for (const basis of ["provider_usage", "provider_billing"])
        expect(act({ [slot]: known("8341", basis) }), `${slot} ${basis}`).toBe(false);
    // the amount of a released action line is tied to no metered value, so only its label guards it
    const released = {
      ...action,
      cost_status: "RELEASED",
      amount: known("0", "server_cap"),
      reserved: na("released"),
      metered: na("released"),
    };
    expect(ok(CostLineV1, released)).toBe(true);
    for (const basis of ["customer_estimate", "customer_reported"])
      expect(ok(CostLineV1, { ...released, amount: known("0", basis) }), basis).toBe(true);
    for (const basis of ["provider_usage", "provider_billing", "fx_ecb", "provider_usage_estimate"])
      expect(ok(CostLineV1, { ...released, amount: known("0", basis) }), `amount ${basis}`).toBe(
        false,
      );
    // nor does the hold carry a provider label, or the customer's report (a hold is not a report)
    for (const basis of ["provider_usage", "provider_billing", "fx_ecb", "customer_reported"])
      expect(
        ok(CostLineV1, { ...waiting, reserved: known("250000", basis) }),
        `reserved ${basis}`,
      ).toBe(false);
    for (const basis of ["server_cap", "customer_estimate"])
      expect(
        ok(CostLineV1, { ...waiting, reserved: known("250000", basis) }),
        `reserved ${basis}`,
      ).toBe(true);
    // a generation line is Levyrail's own measurement: it has the provider's labels, and may also
    // show a figure the customer told us (an action line's rules do not apply to it)
    expect(gen({})).toBe(true);
    const told = known("8341", "customer_reported");
    expect(gen({ amount: told, metered: told })).toBe(true);
  });

  it("lists the duplicate items of a report, which are not counted again", () => {
    const dup = { provider_id: "stripe", provider_request_id: "req_1", amount_micros: "8341" };
    expect(act({ duplicates: [dup] })).toBe(true);
    // a customer's report is about an action: no other line has one
    expect(gen({ duplicates: [dup] })).toBe(false);
    expect(ok(CostLineV1, { ...publish, duplicates: [dup] })).toBe(false);
    expect(act({ duplicates: [] })).toBe(true);
    expect(act({ duplicates: Array.from({ length: 50 }, () => dup) })).toBe(true);
    expect(act({ duplicates: Array.from({ length: 51 }, () => dup) })).toBe(false);
    const bad: object[] = [
      { ...dup, amount_micros: 8341 },
      { ...dup, amount_micros: "08341" },
      { ...dup, amount_micros: "-1" },
      { ...dup, provider_id: "Stripe" },
      { ...dup, provider_request_id: "a b" },
      { ...dup, extra: 1 },
      without(dup, "provider_request_id"),
      without(dup, "amount_micros"),
      without(dup, "provider_id"),
    ];
    for (const b of bad) expect(act({ duplicates: [b] }), JSON.stringify(b)).toBe(false);
  });

  it("shows a released hold as nothing spent: an estimate on it is 0, a late charge keeps its label", () => {
    const released = (amount: object, over: object = {}) => ({
      ...generation,
      cost_status: "RELEASED",
      amount,
      reserved: na("released"),
      metered: na("released"),
      ...over,
    });
    for (const basis of ["server_cap", "customer_estimate"]) {
      expect(ok(CostLineV1, released(known("0", basis))), basis).toBe(true);
      expect(ok(CostLineV1, released(known("510000", basis))), `${basis} 510000`).toBe(false);
      expect(ok(CostLineV1, released(known("1", basis))), `${basis} 1`).toBe(false);
    }
    // a charge billed after the release is real money, and says whose figure it is (ADR-004b §3)
    expect(ok(CostLineV1, released(known("300", "provider_billing")))).toBe(true);
    expect(ok(CostLineV1, released(known("300", "operator_decision")))).toBe(true);
    // the same on an action line, where the estimate is the customer's
    const releasedAction = (amount: object) => ({
      ...released(amount),
      kind: "action",
      estimated: known("250000", "customer_estimate"),
    });
    expect(ok(CostLineV1, releasedAction(known("0", "customer_estimate")))).toBe(true);
    expect(ok(CostLineV1, releasedAction(known("250000", "customer_estimate")))).toBe(false);
    expect(ok(CostLineV1, releasedAction(known("250000", "server_cap")))).toBe(false);
    expect(ok(CostLineV1, releasedAction(known("0", "operator_decision")))).toBe(true);
  });

  it("labels an estimate and a hold as an estimate, whatever kind of line they are on", () => {
    const open = (over: object) => ok(CostLineV1, row("RESERVED", { ...reserved, ...over }));
    for (const basis of ["provider_usage", "provider_billing", "customer_reported", "fx_ecb"]) {
      expect(open({ reserved: known("250000", basis) }), `reserved ${basis}`).toBe(false);
      expect(open({ estimated: known("250000", basis) }), `estimated ${basis}`).toBe(false);
      expect(gen({ estimated: known("250000", basis) }), `estimated ${basis}`).toBe(false);
    }
    for (const basis of ["server_cap", "customer_estimate"]) {
      expect(open({ reserved: known("250000", basis) }), `reserved ${basis}`).toBe(true);
      expect(open({ estimated: known("250000", basis) }), `estimated ${basis}`).toBe(true);
    }
  });

  it("makes the hold the estimate: one figure while both are known (ADR-004a §2, ADR-007 §2.6)", () => {
    const open = (over: object) => ok(CostLineV1, row("RESERVED", { ...reserved, ...over }));
    expect(open({ estimated: known("250000", "customer_estimate") })).toBe(true); // other label, same figure
    expect(open({ estimated: known("1", "server_cap") })).toBe(false);
    expect(open({ estimated: known("250001", "server_cap") })).toBe(false);
    expect(open({ reserved: known("249999", "server_cap"), amount: bare })).toBe(false);
    // the hold alone has nothing to be compared with
    expect(ok(CostLineV1, without(row("RESERVED", reserved), "estimated"))).toBe(true);
  });

  it("says how much a line holds: an open line without its hold is refused (C4 review of #305)", () => {
    // a line whose money is held but whose hold is not shown reads as nothing held (hard rule 7)
    for (const status of ["RESERVED", "PENDING"]) {
      expect(ok(CostLineV1, row(status, reserved)), status).toBe(true);
      expect(ok(CostLineV1, without(row(status, reserved), "reserved")), status).toBe(false);
      // the figure is not carried by the estimate or by the amount alone either
      expect(
        ok(CostLineV1, without(row(status, { ...reserved, amount: pending }), "reserved")),
        status,
      ).toBe(false);
    }
    // a settled line has no hold, and so none is asked of it
    expect(ok(CostLineV1, without(generation, "reserved"))).toBe(true);
    expect(
      ok(
        CostLineV1,
        without(
          {
            ...generation,
            cost_status: "RELEASED",
            amount: known("0", "server_cap"),
            metered: na("x"),
            reconciled: na("x"),
          },
          "reserved",
        ),
      ),
    ).toBe(true);
  });

  it("lets an operator's decision stand as what was metered: charged at the cap (ADR-004b §3)", () => {
    const decided = known("250000", "operator_decision");
    expect(act({ amount: decided, metered: decided })).toBe(true);
    expect(gen({ amount: decided, metered: decided })).toBe(true);
    // it is a measurement, not an estimate or a hold
    expect(act({ estimated: decided })).toBe(false);
    expect(gen({ estimated: decided })).toBe(false);
    expect(ok(CostLineV1, { ...waiting, reserved: decided })).toBe(false);
  });

  it("has an operation id on every line that has a cost status of an operation", () => {
    const lines: [string, object][] = [
      ["RESERVED", row("RESERVED", reserved)],
      ["PENDING", row("PENDING", reserved)],
      ["METERED", row("METERED", {})],
      ["RECONCILED", row("RECONCILED", reconciled)],
      ["RELEASED", row("RELEASED", { amount: known("0", "server_cap"), metered: na("released") })],
    ];
    for (const [status, line] of lines) {
      expect(ok(CostLineV1, line), status).toBe(true);
      expect(
        ok(CostLineV1, { ...line, operation_id: null }),
        `${status} without an operation`,
      ).toBe(false);
    }
    expect(ok(CostLineV1, { ...publish, operation_id: ID })).toBe(true);
    expect(ok(CostLineV1, publish)).toBe(true); // nothing to meter, so no operation
  });

  it("names the billing level of a reconciled value, as the database requires", () => {
    const billed = known("8341", "provider_billing");
    expect(ok(CostLineV1, row("RECONCILED", { amount: billed, reconciled: billed }))).toBe(false);
    expect(ok(CostLineV1, row("RECONCILED", reconciled))).toBe(true);
  });

  it("is strict and names no tenant", () => {
    for (const field of ["org_id", "client_id", "agent_id", "extra"])
      expect(gen({ [field]: ID }), field).toBe(false);
    expect(
      ok(CostLineV1, row("RESERVED", { ...reserved, amount: { ...pending, org_id: ID } })),
    ).toBe(false);
    expect(
      ok(CostLineV1, row("RESERVED", { ...reserved, reserved: { ...hold, org_id: ID } })),
    ).toBe(false);
  });
});

describe("the cost of a receipt", () => {
  const total = (over: unknown) => ok(CostTotalV1, over);
  const cost = (lines: object[], tot: object, over: object = {}) =>
    ok(CostV1, { currency: "USD", lines, total: tot, ...over });
  const sum = (amount_micros: string, extra: object = {}) => ({
    state: "known",
    amount_micros,
    ...extra,
  });
  const part = (micros: string, exact?: object) => ({
    ...generation,
    amount: known(micros, "provider_usage", exact ? { exact } : {}),
    metered: known(micros, "provider_usage", exact ? { exact } : {}),
  });

  it("states a total as known or pending, each with its own amount field", () => {
    expect(total(sum("8341"))).toBe(true);
    expect(total({ state: "pending", known_micros: "8341" })).toBe(true);
    expect(total(sum("1", { exact: { num: "2", den: "3" } }))).toBe(true);
    expect(total({ state: "pending", known_micros: "1", exact: { num: "2", den: "3" } })).toBe(
      true,
    );
    expect(total({ state: "pending", amount_micros: "0" })).toBe(false);
    expect(total({ state: "pending" })).toBe(false); // a pending total says what is known so far
    expect(total({ state: "known", known_micros: "1" })).toBe(false);
    expect(total(sum(8341 as unknown as string))).toBe(false);
    expect(total(sum("-1"))).toBe(false);
    for (const field of ["org_id", "extra"]) {
      expect(total({ ...sum("1"), [field]: ID }), field).toBe(false);
      expect(total({ state: "pending", known_micros: "1", [field]: ID }), field).toBe(false);
    }
  });

  it("holds a total's exact value to its two numbers and nothing else", () => {
    const half = { num: "1", den: "2" };
    expect(total(sum("1", { exact: half }))).toBe(true);
    expect(total(sum("1", { exact: { ...half, extra: 1 } }))).toBe(false);
    expect(total(sum("1", { exact: { num: "01", den: "2" } }))).toBe(false);
    expect(total(sum("1", { exact: { num: "1", den: "02" } }))).toBe(false);
    expect(total(sum("1", { exact: { num: "1", den: "0" } }))).toBe(false);
    expect(total(sum("1", { exact: { num: 1, den: "2" } }))).toBe(false);
    expect(total(sum("1", { exact: { num: "1" } }))).toBe(false);
  });

  it("ties a total's exact value to its rounded amount, as a line does", () => {
    expect(total(sum("0", { exact: third }))).toBe(false);
    expect(total(sum("1", { exact: { num: "2", den: "6" } }))).toBe(false);
    expect(total({ state: "pending", known_micros: "0", exact: third })).toBe(false);
    expect(total({ state: "pending", known_micros: "1", exact: { num: "4", den: "2" } })).toBe(
      false,
    );
  });

  it("stops at a total's exact value that is too long, with that one issue and no work on it", () => {
    // without the stop the amount check would run on the long number and add a second issue
    const long = { num: "1", den: "1" + "0".repeat(3800) };
    const result = CostTotalV1.safeParse({ state: "known", amount_micros: "2", exact: long });
    expect(result.success).toBe(false);
    expect(result.error?.issues).toHaveLength(1);
  });

  it("bounds the denominator of a total's exact value to what 200 lines can add up to", () => {
    // 10^k and 10^k - 1 are consecutive, so coprime, and (n - 1) / n rounds up to 1
    const at = (digits: number) => ({
      num: "9".repeat(digits - 1),
      den: "1" + "0".repeat(digits - 1),
    });
    expect(total(sum("1", { exact: at(3800) }))).toBe(true);
    expect(total(sum("1", { exact: at(3801) }))).toBe(false);
    expect(total({ state: "pending", known_micros: "1", exact: at(3801) })).toBe(false);
  });

  it("has a total that is pending exactly when a line is pending", () => {
    expect(cost([action], sum("8341"))).toBe(true);
    expect(cost([waiting], { state: "pending", known_micros: "0" })).toBe(true);
    expect(cost([waiting], sum("0"))).toBe(false);
    expect(cost([action], { state: "pending", known_micros: "8341" })).toBe(false);
    expect(cost([action, waiting], sum("8341"))).toBe(false);
    expect(cost([action, waiting], { state: "pending", known_micros: "8341" })).toBe(true);
    expect(cost([publish], sum("0"))).toBe(true);
    expect(cost([], sum("0"))).toBe(true);
    // a hold is pending as a RESERVED line too, so it cannot hide behind a known total of 0
    const open = {
      ...generation,
      cost_status: "RESERVED",
      amount: pending,
      reserved: known("250000", "server_cap"),
      metered: bare,
    };
    expect(cost([open], sum("0"))).toBe(false);
    expect(cost([open], { state: "pending", known_micros: "0" })).toBe(true);
  });

  it("makes the total the rounded-up sum of the exact values of the known lines", () => {
    expect(cost([part("5")], sum("999"))).toBe(false);
    expect(cost([part("5"), part("7")], sum("12"))).toBe(true);
    expect(cost([part("5"), part("7")], sum("13"))).toBe(false);
    expect(cost([action, publish], sum("8341"))).toBe(true); // a line not applicable adds nothing
    // 1/3 + 1/3 = 2/3: the total is 1, written with its exact value, and not the sum of the rounded 1 + 1
    const thirds = [part("1", third), part("1", third)];
    expect(cost(thirds, sum("1", { exact: { num: "2", den: "3" } }))).toBe(true);
    expect(cost(thirds, sum("2"))).toBe(false);
    expect(cost(thirds, sum("1"))).toBe(false); // fractional: the exact value is required
    expect(cost(thirds, sum("1", { exact: third }))).toBe(false);
    // 1/3 three times is exactly 1: integral, so no exact value
    const three = [part("1", third), part("1", third), part("1", third)];
    expect(cost(three, sum("1"))).toBe(true);
    expect(cost(three, sum("1", { exact: { num: "1", den: "1" } }))).toBe(false);
    // the sum uses the exact values, not the rounded amounts: 10/3 + 10/3 = 20/3, rounded up to 7
    const tenThirds = { num: "10", den: "3" };
    const two = [part("4", tenThirds), part("4", tenThirds)];
    expect(cost(two, sum("7", { exact: { num: "20", den: "3" } }))).toBe(true);
    expect(cost(two, sum("8"))).toBe(false); // the sum of the rounded lines
    expect(cost(two, sum("7", { exact: { num: "20", den: "4" } }))).toBe(false);
    // fractions can add up to a whole number, which then carries no exact value
    const twoThirds = { num: "2", den: "3" };
    const whole = [part("1", third), part("1", twoThirds)];
    expect(cost(whole, sum("1"))).toBe(true);
    expect(cost(whole, sum("2"))).toBe(false);
    expect(cost(whole, sum("1", { exact: { num: "1", den: "2" } }))).toBe(false); // a fraction ceiling 1, not the sum
    // a fractional total says which fraction: the same numerator over another denominator is not it
    expect(cost(thirds, sum("1", { exact: { num: "2", den: "5" } }))).toBe(false);
    // a pending total counts only what is known so far
    expect(cost([action, waiting], { state: "pending", known_micros: "123" })).toBe(false);
    expect(cost([waiting], { state: "pending", known_micros: "123" })).toBe(false);
    const half = { num: "1", den: "2" };
    expect(
      cost([part("1", half), waiting], { state: "pending", known_micros: "1", exact: half }),
    ).toBe(true);
  });

  it("adds many fractions exactly, whatever their denominators have in common", () => {
    const gcd = (a: bigint, b: bigint): bigint => (b === 0n ? a : gcd(b, a % b));
    const fractions = (pairs: [number, number][]) =>
      pairs.map(([n, d]) =>
        part(String((BigInt(n) + BigInt(d) - 1n) / BigInt(d)), { num: String(n), den: String(d) }),
      );
    const expected = (pairs: [number, number][]) => {
      const L = pairs.reduce((l, [, d]) => (l * BigInt(d)) / gcd(l, BigInt(d)), 1n);
      const N = pairs.reduce((s, [n, d]) => s + BigInt(n) * (L / BigInt(d)), 0n);
      const g = gcd(N, L);
      return { num: N / g, den: L / g };
    };
    const check = (pairs: [number, number][]) => {
      const { num, den } = expected(pairs);
      const micros = String((num + den - 1n) / den);
      const total =
        den === 1n ? sum(micros) : sum(micros, { exact: { num: String(num), den: String(den) } });
      expect(cost(fractions(pairs), total), JSON.stringify(pairs)).toBe(true);
      // the same lines with the sum off by one micro-unit in its fraction are refused
      if (den !== 1n)
        expect(
          cost(
            fractions(pairs),
            sum(micros, { exact: { num: String(num + 1n), den: String(den) } }),
          ),
        ).toBe(false);
    };
    // pairwise coprime denominators, denominators that share factors, repeats, and a whole sum
    check([
      [1, 2],
      [1, 3],
      [1, 5],
      [1, 7],
      [1, 11],
      [1, 13],
      [1, 97],
      [1, 101],
      [5, 10007],
    ]);
    check([
      [1, 4],
      [1, 6],
      [5, 12],
      [7, 8],
      [1, 9],
      [11, 18],
      [1, 25],
      [3, 50],
      [1, 12],
    ]);
    check([
      [1, 3],
      [1, 3],
      [1, 3],
      [2, 3],
      [1, 6],
      [1, 6],
      [1, 6],
    ]);
    check([
      [1, 2],
      [1, 2],
    ]);
    check([
      [1, 6],
      [1, 3],
      [1, 2],
    ]);
    const primes = [2, 3, 5, 7, 11, 13, 17, 19, 23, 29];
    check(
      Array.from(
        { length: 60 },
        (_, i) => [1, (primes[i % primes.length] ?? 2) ** (1 + (i % 3))] as [number, number],
      ),
    );
  });

  it("names a three-letter upper-case currency, bounds its lines, and is strict", () => {
    for (const bad of ["usd", "US", "USDX", ""])
      expect(cost([action], sum("8341"), { currency: bad }), bad).toBe(false);
    expect(
      cost(
        Array.from({ length: 200 }, () => publish),
        sum("0"),
      ),
    ).toBe(true);
    expect(
      cost(
        Array.from({ length: 201 }, () => publish),
        sum("0"),
      ),
    ).toBe(false);
    expect(cost([action], sum("8341"), { org_id: ID })).toBe(false);
    expect(cost([action], { ...sum("8341"), org_id: ID })).toBe(false);
    const whole = { currency: "USD", lines: [], total: sum("0") };
    for (const field of ["currency", "lines", "total"])
      expect(ok(CostV1, without(whole, field)), field).toBe(false);
  });
});

// An answer that breaks the schema is a failed parse, never an exception: a client or a server that
// checks its own output with `safeParse` must get `success: false` (a refinement that runs on a
// string that failed its pattern would throw from `BigInt`).
describe("a malformed cost", () => {
  const JUNK: unknown[] = [
    undefined, // the member is missing
    null,
    0,
    1.5,
    true,
    "",
    "abc",
    "-1",
    "1.5",
    "0x10",
    "1e3",
    " 1",
    "٣", // an Arabic-Indic digit
    "9".repeat(5000),
    [],
    {},
    [{}],
  ];
  /** Every copy of `value` with one member, at any depth, replaced by each junk value. */
  function* variants(value: unknown): Generator {
    if (Array.isArray(value)) {
      const list: unknown[] = value;
      for (const [i, item] of list.entries()) {
        for (const junk of JUNK) yield list.map((v, j) => (j === i ? junk : v));
        for (const v of variants(item)) yield list.map((x, j) => (j === i ? v : x));
      }
    } else if (typeof value === "object" && value !== null) {
      for (const [key, item] of Object.entries(value)) {
        for (const junk of JUNK) {
          // `undefined` stands for a missing member
          yield junk === undefined ? without(value, key) : { ...value, [key]: junk };
        }
        for (const v of variants(item)) yield { ...value, [key]: v };
      }
    }
  }
  const exact = { num: "10", den: "3" };
  const lines = [generation, action, waiting, publish];
  const fractional = {
    ...generation,
    amount: known("4", "provider_usage", { exact }),
    metered: known("4", "provider_usage", { exact }),
  };
  const samples: [string, { safeParse(v: unknown): unknown }, unknown][] = [
    ["amount", MoneyAmountV1, known("4", "provider_usage", { exact })],
    ["pending amount", MoneyAmountV1, pending],
    ["line", CostLineV1, fractional],
    [
      "waiting line",
      CostLineV1,
      {
        ...waiting,
        duplicates: [{ provider_id: "a", provider_request_id: "b", amount_micros: "1" }],
      },
    ],
    ["known total", CostTotalV1, { state: "known", amount_micros: "4", exact }],
    ["pending total", CostTotalV1, { state: "pending", known_micros: "4", exact }],
    [
      "cost",
      CostV1,
      {
        currency: "USD",
        lines: [fractional, ...lines],
        // 10/3 + 8341 + 8341 = 50056/3, rounded up; the waiting line is still pending
        total: { state: "pending", known_micros: "16686", exact: { num: "50056", den: "3" } },
      },
    ],
    [
      "cost with a fractional total",
      CostV1,
      {
        currency: "USD",
        lines: [fractional, fractional],
        total: { state: "known", amount_micros: "7", exact: { num: "20", den: "3" } },
      },
    ],
  ];

  it("is a failed parse, never a thrown error", () => {
    for (const [name, schema, sample] of samples)
      expect((schema.safeParse(sample) as { success: boolean }).success, `${name} is valid`).toBe(
        true,
      );
    const thrown: string[] = [];
    let n = 0;
    for (const [name, schema, sample] of samples)
      for (const v of variants(sample)) {
        n++;
        try {
          schema.safeParse(v);
        } catch (e) {
          if (thrown.length < 5)
            thrown.push(`${name}: ${String(e)} <- ${JSON.stringify(v).slice(0, 200)}`);
        }
      }
    expect(n).toBeGreaterThan(500);
    expect(thrown).toEqual([]);
  });

  it("names the inputs that used to throw", () => {
    const money = (exact: object, micros = "1") => ({
      state: "known",
      amount_micros: micros,
      basis: "provider_usage",
      exact,
    });
    for (const exactValue of [
      { num: "abc", den: "3" },
      { num: "1", den: "abc" },
      { num: "1", den: "0" },
    ])
      expect(MoneyAmountV1.safeParse(money(exactValue)).success).toBe(false);
    expect(MoneyAmountV1.safeParse(money({ num: "1", den: "3" }, "abc")).success).toBe(false);
    expect(MoneyAmountV1.safeParse(money({ num: "1", den: "3" }, "1.5")).success).toBe(false);
    expect(CostTotalV1.safeParse({ state: "known", amount_micros: "abc", exact }).success).toBe(
      false,
    );
    const withAmount = (amount_micros: string) => ({
      ...generation,
      amount: known(amount_micros, "provider_usage"),
    });
    expect(
      CostV1.safeParse({
        currency: "USD",
        lines: [withAmount("abc")],
        total: { state: "known", amount_micros: "0" },
      }).success,
    ).toBe(false);
    expect(
      CostV1.safeParse({
        currency: "USD",
        lines: [generation],
        total: { state: "known", amount_micros: "x" },
      }).success,
    ).toBe(false);
  });
});
