// R7W-1 and R7W-3 (C9, ops #5 8162161505): "checked at the source" always says "where it can"
// (hard rule 6: Levyrail verifies only what it can read back), and the FAQ says it one way in its
// three answers, in the page and in its JSON-LD. Static files: two-tenant N/A.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const pub = resolve(import.meta.dirname, "../landing/public");
const raw = (page: string) => readFileSync(resolve(pub, page), "utf8");
const text = (page: string) =>
  raw(page)
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");
const where = "Levyrail checks the result at the source where it can.";

describe("R7W-1: the source claim says where it can", () => {
  it.each(["index.html", "early-access.html"])("%s", (page) => {
    expect(text(page)).toContain(where);
    expect(text(page)).not.toContain("Verify the result at the source.");
  });

  it("the observability comparison says where Levyrail can read it back", () => {
    expect(text("levyrail-vs-agent-observability.html")).toContain(
      "what really happened, checked at the source where Levyrail can read it back.",
    );
  });
});

describe("R7W-3: the FAQ says it one way", () => {
  const ld = JSON.parse(
    /<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(raw("faq.html"))?.[1] ?? "{}",
  ) as unknown;
  const answers = JSON.stringify(ld);
  it.each([
    "After the action, Levyrail reads the result at the source where it can and gives a verdict in a receipt: verified, or only reported by the agent.",
    "Levyrail also checks after: it reads the result at the source where it can and gives a verdict in each receipt, verified or only reported by the agent.",
    "Levyrail reads the result at the source where it can and gives a verdict in a signed receipt.",
  ])("page and JSON-LD: %s", (sentence) => {
    expect(text("faq.html")).toContain(sentence);
    expect(answers).toContain(sentence);
  });

  it("no answer keeps the old wording", () => {
    expect(text("faq.html")).not.toMatch(/checks the result itself|does so itself/);
  });
});
