// C13-S1 (ADR-018 §6 "Keys", as amended on 29/12): a key is listed before it may sign, and until its
// `activated_at` it is absent. The cases are shared with the Python library:
// tests/contract/fixtures/signed-receipts/key-activation.json.
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { verifyReceipt } from "../src/index.js";

const file = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`../../../tests/contract/fixtures/signed-receipts/${name}`, import.meta.url), "utf8")); // prettier-ignore
const { jwks, cases } = file("jws.json") as {
  jwks: { main: { issuer: string; keys: Record<string, unknown>[] } };
  cases: { name: string; jws: string }[];
};
const activation = file("key-activation.json") as {
  cases: { name: string; set: Record<string, unknown>; usable: boolean }[];
};
const jws = cases.find((c) => c.name === "valid: an active key")?.jws ?? "";
const [first, ...rest] = jwks.main.keys;
const verifyWith = async (set: Record<string, unknown>) =>
  verifyReceipt(jws, { ...jwks.main, keys: [{ ...first, ...set }, ...rest] });

describe("a key listed before it is active (ADR-018 §6)", () => {
  afterEach(() => void vi.useRealTimers());

  it.each(activation.cases)("activated_at $name: usable $usable", async (c) => {
    const v = await verifyWith(c.set);
    expect(v.result).toBe(c.usable ? "valid" : "unknown_kid");
    expect("payload" in v).toBe(c.usable);
  });

  it("a set that does not name the time keeps working", async () => {
    const { activated_at: _, ...bare } = first ?? {};
    const v = await verifyReceipt(jws, { ...jwks.main, keys: [bare, ...rest] });
    expect(v.result).toBe("valid");
  });

  it("the same saved set works from five minutes before the time, by the reader's clock", async () => {
    const at = Date.parse("2027-03-01T00:00:00.000Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    for (const [now, result] of [
      [at - 300_001, "unknown_kid"],
      [at - 300_000, "valid"],
      [at, "valid"],
    ] as const) {
      vi.setSystemTime(now);
      expect((await verifyWith({ activated_at: "2027-03-01T00:00:00.000Z" })).result).toBe(result);
    }
  });
});
