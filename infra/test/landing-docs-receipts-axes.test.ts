// /docs-receipts names who records the execution, the API field of the evidence level with the
// contract's values, and what an erasure removes (docs/api-spec-v1.md §2 and the erasure note;
// ADR-007). Two-tenant data: N/A (static text).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { EVIDENCE_LEVELS } from "../../packages/contracts/src/api/delegated.js";

const root = resolve(import.meta.dirname, "../..");
const html = readFileSync(resolve(root, "infra/landing/public/docs-receipts.html"), "utf8");
const text = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

describe("the receipts page on execution, evidence level and erasure", () => {
  it("says Levyrail records the execution when it runs the action", () => {
    expect(text).toContain(
      "Levyrail records this itself when it runs the action; when the agent runs it, it is what the agent reported.",
    );
    expect(text).not.toMatch(/Execution: what the agent reported/);
  });

  it("names evidence_level with exactly the contract's values", () => {
    expect(text).toContain("In the API this is evidence_level");
    const named = [...html.matchAll(/<code>(verified|observed|self_reported)<\/code>/g)].map(
      (m) => m[1],
    );
    expect([...named].sort()).toEqual([...EVIDENCE_LEVELS].sort());
    expect(text).toContain("It is empty until the outcome is known.");
  });

  it("says an erasure removes the evidence but keeps each check's result", () => {
    expect(text).toContain(
      "If the workspace's content is erased, the evidence is removed, but each check's result and time stay.",
    );
  });
});
