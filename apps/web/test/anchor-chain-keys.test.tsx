import { describe, expect, it } from "vitest";
import { anchorLines, readChain } from "../src/anchor-lines.js";
import { readDay } from "../src/public-anchors.js";

/** C10 T12: a chain entry with a key the contract (`AnchorChainEntry`, strict) refuses is no entry. */
const HEX = "a".repeat(64);
const chain = {
  chain: "eip155:8453",
  status: "anchored",
  tx: `0x${"ab".repeat(32)}`,
  block: "1",
  block_time: "2026-12-17T00:20:11.000Z",
};
const withExtra = { ...chain, note: "x" };

describe("a chain entry has exactly the contract's keys", () => {
  it("readChain refuses one more key", () => {
    expect(readChain(chain)).not.toBeNull();
    expect(readChain(withExtra)).toBeNull();
  });

  it("so a receipt shows no anchoring line for it", () => {
    const entry = (c: unknown) => ({
      schema: "levyrail.receipt_anchor.v1",
      receipt_version: 2,
      kid: "lr-202612-1a2b3c4d",
      period: "2026-12-16",
      tree_size: 64,
      leaf_index: 17,
      salt: HEX,
      path: [HEX],
      root: HEX,
      chains: [c],
    });
    expect(anchorLines([entry(chain)]).kind).toBe("lines");
    expect(anchorLines([entry(withExtra)]).kind).toBe("none");
  });

  it("and /anchors refuses the day", () => {
    const day = (c: unknown) => ({ period: "2026-12-16", tree_size: 64, root: HEX, chains: [c] });
    expect(readDay(day(chain))).not.toBeNull();
    expect(readDay(day(withExtra))).toBeNull();
  });
});
