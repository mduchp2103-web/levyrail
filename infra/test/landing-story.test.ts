// The landing's story (ops #5 8137095805, approved in 8146392239 point 4): checks and receipts
// first, approval when it matters. Static files: two-tenant N/A.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "../..");
const text = (file: string) =>
  readFileSync(resolve(root, file), "utf8")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");
const lead =
  "Levyrail checks what your AI agents did, at the source where it can, and keeps a signed receipt.";

describe("the landing's story leads with checks and receipts", () => {
  it("the docs lead and llms.txt open with the same sentence", () => {
    expect(text("infra/landing/public/docs.html")).toContain(
      `${lead} Before they act, it can also ask your policy and a person.`,
    );
    expect(readFileSync(resolve(root, "infra/landing/public/llms.txt"), "utf8")).toContain(
      `> ${lead}`,
    );
  });

  it("the FAQ says what happens after the agent acts before the proposal steps", () => {
    const t = text("infra/landing/public/faq.html");
    const after = t.indexOf(
      "After your agent acts, Levyrail reads the result at the source where it can and gives a verdict in a signed receipt.",
    );
    expect(after).toBeGreaterThan(-1);
    expect(t.indexOf("If you want a say before it acts, each action is proposed")).toBeGreaterThan(
      after,
    );
  });

  it("the README opens with the receipt, then approval", () => {
    expect(text("README.md")).toContain(
      "Get a receipt of what your AI agents did, and approve what matters before they act.",
    );
  });
});
