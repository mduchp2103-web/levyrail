// /security says what the beta does (docs/BETA_SCOPE.md §1 point 3: customers get delegated mode
// only, Levyrail holds no customer passwords; docs/lev-010/spec-erasure.md: erasure deletes or
// redacts, and keeps ids, hashes, cost amounts and an erasure record). Two-tenant data: N/A.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "../..");
const read = (path: string) => readFileSync(resolve(root, path), "utf8");
const text = read("infra/landing/public/security.html")
  .replace(/<[^>]+>/g, " ")
  .replace(/\s+/g, " ");

describe("the security page on WordPress access and erasure", () => {
  it("says Levyrail does not sign in to a customer's WordPress site, as the beta scope says", () => {
    expect(text).toContain(
      "During the beta, Levyrail does not sign in to your WordPress site or hold its password.",
    );
    expect(text).not.toMatch(/Author-only account/);
    expect(read("docs/BETA_SCOPE.md")).toMatch(/Customers get delegated mode only/);
  });

  it("says erasure deletes or redacts and keeps what receipts need", () => {
    expect(text).toContain(
      "we close your account and delete or redact its personal data and content. Ids, hashes, cost amounts and a record of the request are kept, so receipts stay consistent.",
    );
    expect(text).not.toMatch(/we delete your account and its data/);
  });

  it("makes no firm promise on handling a report", () => {
    expect(text).toContain("We aim to confirm that we received your report");
  });
});
