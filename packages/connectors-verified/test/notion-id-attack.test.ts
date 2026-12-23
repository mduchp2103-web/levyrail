// ADR-032 §3.2: attack cases for the one spelling of a Notion id (C10, independent tester). The
// route compares the caller's `object.id` with the plan's only after this spelling, so two ids
// that differ must never share one, and a string that is no id must never get one.
import { createRegistry, type Adapter } from "@levyrail/actions-core";
import { describe, expect, it } from "vitest";
import * as pkg from "../src/index.js";
import { canonicalNotionId } from "../src/common.js";

const ALL = Object.entries(pkg)
  .filter(([name]) => name.endsWith("Adapter"))
  .map(([, a]) => a as Adapter);

/** A seeded generator, so a failure repeats. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}
const HEX = "0123456789abcdef";
const hex32 = (r: () => number) =>
  Array.from({ length: 32 }, () => HEX[Math.floor(r() * 16)]).join("");
const dashed = (h: string) =>
  `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;

describe("canonicalNotionId", () => {
  it("one id has one spelling, however it is cased or dashed; two ids never share one", () => {
    const r = rng(8021);
    const seen = new Map<string, string>();
    for (let i = 0; i < 2000; i++) {
      const h = hex32(r);
      const want = dashed(h);
      const variants = [
        h,
        h.toUpperCase(),
        want,
        want.toUpperCase(),
        // dashes in other places are Notion's own leniency: still the same 32 digits
        h.replace(/(.{4})/g, "$1-").slice(0, -1),
      ];
      for (const v of variants) expect(canonicalNotionId(v), v).toBe(want);
      const prior = seen.get(want);
      expect(prior === undefined || prior === h, want).toBe(true);
      seen.set(want, h);
    }
    // one digit apart is another id
    const base = "3f1c0d6e9a2b4c7d8e5f1a2b3c4d5e6f";
    for (let at = 0; at < 32; at++) {
      const flipped = base.slice(0, at) + (base[at] === "a" ? "b" : "a") + base.slice(at + 1);
      expect(canonicalNotionId(flipped), `digit ${String(at)}`).not.toBe(canonicalNotionId(base));
    }
  });

  it("a string that is not exactly 32 hex digits plus dashes has no spelling", () => {
    const good = "3f1c0d6e9a2b4c7d8e5f1a2b3c4d5e6f";
    const bad = [
      "",
      " ",
      "-".repeat(32),
      `${good}\n`,
      `\n${good}`,
      ` ${good}`,
      `${good} `,
      `${good}\u0000`,
      `{${dashed(good)}}`,
      `urn:uuid:${dashed(good)}`,
      `https://www.notion.so/Page-${good}`,
      `${good}${good}`,
      `${good}0`,
      good.slice(1),
      `${good.slice(0, 31)}g`,
      // fullwidth digits and other look-alikes are not hex digits
      good.replace(/3/g, "\uFF13"),
      good.replace(/a/g, "\u0430"),
      good.replace(/f/g, "\u1d41"),
      `${good.slice(0, 16)}\u2010${good.slice(16)}`,
      `${good.slice(0, 16)}\u2212${good.slice(16)}`,
      `${good.slice(0, 16)}_${good.slice(16)}`,
      `${good.slice(0, 16)}\u200b${good.slice(16)}`,
      "\u{1d7ce}".repeat(32),
    ];
    for (const b of bad) expect(canonicalNotionId(b), JSON.stringify(b)).toBeNull();
    expect(canonicalNotionId(null)).toBeNull();
  });

  it("the spelling is lower case, dashed 8-4-4-4-12, and again the spelling of itself", () => {
    const r = rng(77);
    for (let i = 0; i < 500; i++) {
      const c = canonicalNotionId(hex32(r).toUpperCase());
      expect(c).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      expect(canonicalNotionId(c)).toBe(c);
    }
  });
});

describe("the registry never answers for what it was not given", () => {
  const registry = createRegistry(ALL);

  it("no type name made of Object.prototype members, case changes or padding is verifiable", () => {
    for (const t of [
      "__proto__",
      "constructor",
      "toString",
      "hasOwnProperty",
      "notion.__proto__",
      "NOTION.UPDATE_PAGE",
      "Notion.update_page",
      " notion.update_page",
      "notion.update_page ",
      "notion.update_page\n",
      "notion.update_page\u0000",
      "notion.update_page.extra",
      "notion.",
      "notion",
      "",
    ])
      expect([t, registry.verifiable(t)]).toEqual([t, null]);
    for (const t of [null, undefined, 7, {}, [], ["notion.update_page"]])
      expect(registry.verifiable(t as string)).toBeNull();
  });

  it("a rule answers for a payload without throwing, whatever the payload holds", () => {
    const rule = registry.verifiable("notion.update_page")?.rule;
    if (rule?.kind !== "in_payload") throw new Error("expected in_payload");
    for (const page_id of [null, 7, true, {}, [], "", "x".repeat(100_000), "\u0000"] as never[]) {
      const id = rule.objectIdOf({ page_id });
      // the id is the payload's own string or nothing; never a made-up one
      expect(id).toBe(typeof page_id === "string" ? page_id : null);
    }
    // the adapter itself refuses what is no page id before any rule runs
    const upd = ALL.find((a) => Array.isArray(a.types) && a.types.includes("notion.update_page"));
    for (const page_id of [7, null, "", "not-a-page", "x".repeat(100_000)] as never[])
      expect(() => upd?.prepare({ page_id, properties: { Status: "Done" } })).toThrow();
  });
});
