// R11-10 (ops #2, C9's sentence): approval is by a person, in the dashboard or in a linked chat
// account when that is turned on (chat routes: apps/api/src/routes/chat-press.ts). Static files:
// two-tenant N/A.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const pub = resolve(import.meta.dirname, "../landing/public");
const text = (page: string) =>
  readFileSync(resolve(pub, page), "utf8")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");
const sentence =
  "a person approves the action in the dashboard or, if you turn it on, in a linked chat account.";

describe("R11-10: where a person approves", () => {
  it.each(["docs-mcp.html", "docs-api.html"])(
    "%s names the dashboard and a linked chat",
    (page) => {
      expect(text(page)).toContain(sentence);
    },
  );

  it("never says approval is in the dashboard only", () => {
    for (const page of ["docs-mcp.html", "docs-api.html", "faq.html"])
      expect(text(page)).not.toMatch(/approved in the dashboard/);
  });
});
