// R7TS-9 (ADR-018 §6 "Keys", as amended on 28/12): a listed key is used only when it is a public
// signing key. One that lists a private member, another use or other key operations is absent. The
// cases are shared with the Python library: tests/contract/fixtures/signed-receipts/key-shape.json.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { verifyReceipt } from "../src/index.js";

const file = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`../../../tests/contract/fixtures/signed-receipts/${name}`, import.meta.url), "utf8")); // prettier-ignore
const { jwks, cases } = file("jws.json") as {
  jwks: { main: { issuer: string; keys: Record<string, unknown>[] } };
  cases: { name: string; jws: string }[];
};
const shape = file("key-shape.json") as {
  cases: { name: string; set: Record<string, unknown>; usable: boolean }[];
};
const jws = cases.find((c) => c.name === "valid: an active key")?.jws ?? "";
const [first, ...rest] = jwks.main.keys;

describe("the shape of a listed key (ADR-018 §6)", () => {
  it.each(shape.cases)("$name: usable $usable", async (c) => {
    const keys = [{ ...first, ...c.set }, ...rest];
    const v = await verifyReceipt(jws, { ...jwks.main, keys });
    expect(v.result).toBe(c.usable ? "valid" : "unknown_kid");
  });

  it("the published keys pass", () => {
    expect(shape.cases.filter((c) => c.usable).length).toBeGreaterThan(0);
    expect(jwks.main.keys.every((k) => k["use"] === "sig")).toBe(true);
  });
});
