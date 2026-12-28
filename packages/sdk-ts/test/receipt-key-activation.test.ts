// C13-S1 (ADR-018 §6 "Keys", as amended on 29/12): a key is listed before it may sign, and until its
// `activated_at` it is absent. The cases are shared with the Python library:
// tests/contract/fixtures/signed-receipts/key-activation.json.
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  verifyConfirmation,
  verifyEvidencePack,
  verifyReceipt,
  verifyVerificationReceipt,
} from "../src/index.js";

const file = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`../../../tests/contract/fixtures/${name}`, import.meta.url), "utf8")); // prettier-ignore
const { jwks, cases } = file("signed-receipts/jws.json") as {
  jwks: { main: { issuer: string; keys: Record<string, unknown>[] } };
  cases: { name: string; jws: string }[];
};
const activation = file("signed-receipts/key-activation.json") as {
  cases: { name: string; set: Record<string, unknown>; result: string }[];
};
const jws = cases.find((c) => c.name === "valid: an active key")?.jws ?? "";
const [first, ...rest] = jwks.main.keys;
const verifyWith = async (set: Record<string, unknown>) =>
  verifyReceipt(jws, { ...jwks.main, keys: [{ ...first, ...set }, ...rest] });

describe("a key listed before it is active (ADR-018 §6)", () => {
  afterEach(() => void vi.useRealTimers());

  it.each(activation.cases)("activated_at $name: $result", async (c) => {
    const v = await verifyWith(c.set);
    expect(v.result).toBe(c.result);
    expect("payload" in v).toBe(c.result === "valid");
  });

  it("a set that does not name the time keeps working", async () => {
    const bare = { ...first };
    delete bare["activated_at"];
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

  // every kind of signature finds its key in one place; this holds a later split to the rule
  it.each([
    "verification-receipts/jws.json",
    "confirmations/jws.json",
    "evidence-packs/packs.json",
  ])("the first case of %s follows", async (name) => {
    const set = file(name) as {
      jwks: { main: { keys: Record<string, unknown>[] } };
      cases: Record<string, string>[];
    };
    const c = set.cases[0] ?? {};
    const id = (k: string) => c[k] ?? "";
    const run = async (change: Record<string, unknown>) => {
      const keys = { ...set.jwks.main, keys: set.jwks.main.keys.map((k) => ({ ...k, ...change })) };
      if (name.startsWith("verification"))
          return verifyVerificationReceipt(id("jws"), keys, { expectedVerificationId: id("expected_verification_id") }); // prettier-ignore
      if (name.startsWith("confirmations"))
          return verifyConfirmation(id("jws"), keys, { expectedConfirmationId: id("expected_confirmation_id") }); // prettier-ignore
      return verifyEvidencePack(Buffer.from(id("pack"), "base64"), keys, { expectedKind: "action", expectedReceiptId: id("expected_receipt_id") }); // prettier-ignore
    };
    expect((await run({})).result).toBe("valid");
    expect((await run({ activated_at: "9999-12-31T23:59:59.999Z" })).result).toBe("unknown_kid");
  });
});
