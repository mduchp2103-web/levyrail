import { describe, expect, it } from "vitest";
import { CONNECTOR_PROVIDERS } from "../../../packages/contracts/src/api/index.js";
import { PROVIDERS } from "../src/ConnectorRead.js";

/**
 * C7's nit at 14311b94: the receipt's words for a connector's provider are written by hand. A
 * provider the contract adds later would show as `unrecognised` (safe, but worse), so this fails
 * until it has words. The contract's `failed`, `error` and `matched_by` enums are not exported.
 */
describe("the receipt's provider words and the contract", () => {
  it("name every provider the contract knows, and no other", () => {
    expect(Object.keys(PROVIDERS).sort()).toEqual([...CONNECTOR_PROVIDERS].sort());
  });
});
