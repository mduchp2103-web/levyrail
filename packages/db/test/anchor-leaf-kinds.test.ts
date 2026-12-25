// anchorBatchInput (packages/db/src/anchor/jobs.ts): the leaf kinds the worker's code knows. A kind it does
// not know stops the build, so that no batch is ever built with a leaf left out (ADR-023 §2.1). Pure: the
// database is a stub that answers with one row.
import { expect, it } from "vitest";
import { anchorBatchInput, type Db } from "../src/index.js";

const id = "00000000-0000-4000-8000-000000000001";
const inputOf = (...kinds: readonly unknown[]) => {
  const rows = kinds.map((kind) => ({ cut_at: "2026-12-17T00:00:00Z", signature_id: id, jws: "a.b.c", kind })); // prettier-ignore
  const db = { execute: () => Promise.resolve({ rows }) } as unknown as Db;
  return anchorBatchInput(db, { jobId: id, claimToken: id });
};

it("knows a receipt's, a verification's and a confirmation's leaf", async () => {
  const input = await inputOf("receipt", "verification", "confirmation");
  expect(input?.rows.map((r) => r.kind)).toEqual(["receipt", "verification", "confirmation"]);
});

it("refuses the whole input for a kind it does not know, or none", async () => {
  await expect(inputOf("receipt", "evidence_pack")).rejects.toThrow("unknown leaf kind");
  await expect(inputOf("receipt", null)).rejects.toThrow("unexpected column type");
});
