// /docs-receipts says who may make a receipt public and when, as main does: the publication route
// needs the `admin` role (apps/api/src/routes/publication.ts, ADR-017 §2.2), and a receipt is
// eligible only when verified with stored evidence from a public address, not a sandbox action and
// not erased (docs/api-spec-v1.md §6.6, migration 0097). Two-tenant data: N/A (static text).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "../..");
const read = (path: string) => readFileSync(resolve(root, path), "utf8");
const text = read("infra/landing/public/docs-receipts.html")
  .replace(/<[^>]+>/g, " ")
  .replace(/\s+/g, " ");

describe("the receipts page on making a receipt public", () => {
  it("names the admin role, a public address, and the two exclusions", () => {
    expect(text).toContain(
      "An admin of the workspace can make a public link on the receipt page once the action has succeeded and been verified with stored evidence read from a public address.",
    );
    expect(text).toContain(
      "Sandbox actions and receipts whose content was erased cannot be made public.",
    );
    expect(text).not.toMatch(/a person in the workspace can make a public link/i);
  });

  it("matches the role the publication route asks for", () => {
    expect(read("apps/api/src/routes/publication.ts")).toMatch(
      /requireRole\(c, state\.session\.role, "admin"\)/,
    );
  });
});
