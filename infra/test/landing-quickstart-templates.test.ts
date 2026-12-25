// /docs-quickstart's policy step names the dashboard's templates (second walk, levyrail-ops #5
// 8079452697): Policies › Templates offers "For calls to your own APIs" when the dashboard is built
// with VITE_POLICY_TEMPLATES=1, as production is. Two-tenant data: N/A (static text).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "../..");
const read = (path: string) => readFileSync(resolve(root, path), "utf8");
const t = read("infra/landing/public/docs-quickstart.html")
  .replace(/<[^>]+>/g, "")
  .replace(/\s+/g, " ");

describe("the quickstart's policy step uses the templates", () => {
  it("says how to let the agent act alone through a template, in the dashboard's own words", () => {
    expect(t).toContain(
      "To let the agent do some things alone, open Policies › Templates, choose a template such as “For calls to your own APIs”, enter the hosts and the most one action may cost, then review the new policy and save it.",
    );
    expect(t).not.toContain("JSON document");
    expect(read("apps/web/src/PolicyTabs.tsx")).toContain('label: "Templates"');
    expect(read("packages/contracts/src/api/policy-templates.ts")).toContain(
      '"For calls to your own APIs"',
    );
  });
});
