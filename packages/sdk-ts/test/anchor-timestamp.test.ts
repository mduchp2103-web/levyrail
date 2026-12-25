// The `timestamp` of an anchor entry (ADR-035 §3.4) in `verifyAnchorProof`: optional in every kind,
// held to the contract's closed form, and without any weight in the result. The shared vectors of
// tests/contract/fixtures/receipt-anchors/timestamps.json.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { AnchorTimestamp } from "../../contracts/src/api/receipt-anchor.js";
import { type AnchorKind, verifyAnchorProof } from "../src/index.js";

interface Case {
  readonly name: string;
  readonly kind: AnchorKind;
  readonly jws: string;
  readonly anchor: Record<string, unknown>;
  readonly expected: { readonly result: string };
}
const { cases } = JSON.parse(
  readFileSync(
    new URL("../../../tests/contract/fixtures/receipt-anchors/timestamps.json", import.meta.url),
    "utf8",
  ),
) as { cases: Case[] };
const KINDS: readonly AnchorKind[] = ["receipt", "verification", "confirmation"];

describe("the timestamp of an anchor entry (ADR-035 §3.4)", () => {
  it.each(cases)("$name → $expected.result", async (c) => {
    expect(await verifyAnchorProof(c.jws, c.anchor, { kind: c.kind })).toEqual(c.expected);
  });

  it.each(cases.filter((c) => "timestamp" in c.anchor))(
    "$name: malformed exactly when the contract refuses the timestamp",
    (c) => {
      const ok = AnchorTimestamp.safeParse(c.anchor["timestamp"]).success;
      expect(ok).toBe(c.expected.result !== "malformed");
    },
  );

  it("covers every status in every kind", () => {
    const seen = new Set(
      cases
        .filter((c) => c.expected.result === "included")
        .map(
          (c) =>
            `${c.kind} ${String((c.anchor["timestamp"] as { status?: string } | undefined)?.status)}`,
        ),
    );
    for (const kind of KINDS)
      for (const status of ["undefined", "pending", "stamped", "failed"])
        expect(seen.has(`${kind} ${status}`), `${kind} ${status}`).toBe(true);
  });
});
