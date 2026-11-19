/**
 * Golden cases: hand-computed results from the law, run through the engine with the REAL
 * RulePack of knowledge/rulepacks/. See test/golden/README.md.
 */
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { type Rational, equals, parseDecimal, rational } from "@levyrail/money";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";
import { determineLiability, determineTax, parseEngineInput } from "../src/index.js";

const GOLDEN = fileURLToPath(new URL("./golden/", import.meta.url));
const RULEPACKS = fileURLToPath(new URL("../../../knowledge/rulepacks/", import.meta.url));

interface Expected {
  status: string;
  review_reasons?: string[];
  jurisdiction?: string;
  mechanism?: string;
  rate?: string;
  liability_role?: string;
  payment_net?: string;
  payment_tax?: string;
  tax_currency?: string;
  taxable_base_tax_currency?: string;
  tax_amount_tax_currency?: string;
  fx_source?: string;
  fx_rate_date?: string;
  supply_chain_computed_leg?: string;
}

interface GoldenCase {
  id: string;
  title: string;
  input: Record<string, unknown>;
  expected: Expected;
  working: string;
  basis: { source: string; location: string }[];
  engine_gap?: { status: string; review_reasons: string[]; question: string };
}

/** Objects merged key by key; lists and scalars replaced. */
function merge(base: unknown, patch: unknown): unknown {
  if (
    typeof base !== "object" ||
    base === null ||
    Array.isArray(base) ||
    typeof patch !== "object" ||
    patch === null ||
    Array.isArray(patch)
  )
    return patch;
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(patch)) out[k] = merge(out[k], v);
  return out;
}

const exact = (s: string): Rational => {
  const m = /^(-?\d+)\/(\d+)$/.exec(s);
  return m?.[1] !== undefined && m[2] !== undefined
    ? rational(BigInt(m[1]), BigInt(m[2]))
    : parseDecimal(s);
};

function expectExact(actual: Rational | null | undefined, want: string, what: string): void {
  expect(actual, what).not.toBeNull();
  if (actual === null || actual === undefined) return;
  expect(
    equals(actual, exact(want)),
    `${what}: ${String(actual.num)}/${String(actual.den)} ≠ ${want}`,
  ).toBe(true);
}

function loadJurisdiction(jur: string) {
  const dir = `${GOLDEN}${jur.toLowerCase()}/`;
  const base = parse(readFileSync(`${dir}_base.yaml`, "utf8")) as unknown;
  const cases = readdirSync(dir)
    .filter((f) => f.endsWith(".yaml") && !f.startsWith("_"))
    .sort()
    .map((f) => parse(readFileSync(`${dir}${f}`, "utf8")) as GoldenCase);
  const packs = Object.fromEntries(
    readdirSync(RULEPACKS).flatMap((j) =>
      readdirSync(`${RULEPACKS}${j}`)
        .filter((f) => f.endsWith(".json"))
        .sort()
        .slice(-1)
        .map((f) => [j, JSON.parse(readFileSync(`${RULEPACKS}${j}/${f}`, "utf8")) as unknown]),
    ),
  );
  return { base, cases, packs };
}

function inputOf(base: unknown, c: GoldenCase) {
  const raw = merge(base, c.input) as {
    facts: { consideration: { amount_atomic: string | bigint } };
  };
  raw.facts.consideration.amount_atomic = BigInt(raw.facts.consideration.amount_atomic);
  return parseEngineInput(raw);
}

describe("golden cases: Poland, real RulePack", () => {
  const { base, cases, packs } = loadJurisdiction("PL");

  it("uses an active Polish RulePack and has cases", () => {
    expect((packs.PL as { meta: { status: string } }).meta.status).toBe("active");
    expect(cases.length).toBeGreaterThanOrEqual(15);
  });

  it.each(cases.map((c) => [c.id, c] as const))("%s", (_id, c) => {
    expect(c.basis.length, "every case cites the law").toBeGreaterThan(0);
    const input = inputOf(base, c);
    const r = determineTax(input, packs as never);
    const l = determineLiability(input, packs as never);

    if (c.engine_gap !== undefined) {
      // Known gap: the engine must stop with exactly this reason, never give a number.
      expect(c.engine_gap.question.length).toBeGreaterThan(0);
      expect(r.status).toBe(c.engine_gap.status);
      expect(r.review_reasons).toEqual(c.engine_gap.review_reasons);
      expect(r.tax_side).toBeNull();
      return;
    }

    const e = c.expected;
    expect(r.status).toBe(e.status);
    if (e.review_reasons !== undefined) expect(r.review_reasons).toEqual(e.review_reasons);
    if (e.status !== "calculated") {
      expect(r.tax_side).toBeNull();
      return;
    }
    expect(r.review_reasons).toEqual([]);
    expect(r.jurisdiction).toBe(e.jurisdiction);
    expect(l.place_of_supply).toBe(e.jurisdiction);
    expect(r.mechanism).toBe(e.mechanism);
    expect(r.liability?.role).toBe(e.liability_role);
    if (e.rate !== undefined) expectExact(r.rate, e.rate, "rate");
    if (e.payment_net !== undefined) expectExact(r.payment_side?.net, e.payment_net, "net");
    if (e.payment_tax !== undefined) expectExact(r.payment_side?.tax, e.payment_tax, "tax");
    expect(r.tax_side?.tax_currency).toBe(e.tax_currency);
    if (e.taxable_base_tax_currency !== undefined)
      expectExact(
        r.tax_side?.taxable_base_tax_currency,
        e.taxable_base_tax_currency,
        "base (tax currency)",
      );
    if (e.tax_amount_tax_currency !== undefined)
      expectExact(
        r.tax_side?.tax_amount_tax_currency,
        e.tax_amount_tax_currency,
        "tax (tax currency)",
      );
    if (e.fx_source !== undefined) {
      expect(r.tax_side?.fx?.source).toBe(e.fx_source);
      expect(r.tax_side?.fx?.rate_date).toBe(e.fx_rate_date);
    } else {
      expect(r.tax_side?.fx).toBeNull();
    }
    if (e.supply_chain_computed_leg !== undefined)
      expect(r.supply_chain?.computed_leg).toBe(e.supply_chain_computed_leg);
    expect(r.rule_pack).toMatchObject({ jurisdiction: "PL", version: "2026-11-19.1" });
  });
});
