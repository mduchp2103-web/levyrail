// The FAQ makes six claims the way main does them (C9 8060922646): verification only where
// Levyrail can read the result back, a kill switch that refuses new actions and revokes issued
// tokens, review and audit as they run, and payments kept within spending limits. Each sentence
// is the same in the JSON-LD answers and in the visible text, and the overstated phrases are gone.
// Sources: infra/landing/public/faq.html, landing-jsonld-claims.test.ts (the hedge on the index).
// Two-tenant data: N/A (static text).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const html = readFileSync(resolve(import.meta.dirname, "../landing/public/faq.html"), "utf8");
const squash = (s: string) => s.replace(/\s+/g, " ").trim();
const body = html.split("<body>")[1] ?? "";
const visible = squash(body.replace(/<script[\s\S]*?<\/script>/g, "").replace(/<[^>]+>/g, ""));
const answers = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)]
  .flatMap(
    (m) =>
      (JSON.parse(m[1] ?? "{}") as { "@graph"?: { mainEntity?: unknown[] }[] })["@graph"] ?? [],
  )
  .flatMap((n) => (n.mainEntity ?? []) as { acceptedAnswer?: { text?: string } }[])
  .map((q) => squash(q.acceptedAnswer?.text ?? ""));
const ld = answers.join(" ");

const both = [
  "After the action, Levyrail checks the result itself where it can read it back, and issues a receipt that says whether the work was verified or only reported by the agent.",
  "Levyrail also verifies after: where it can read the outcome back, it does so itself, and each receipt says whether the result was verified or only reported by the agent.",
  "A kill switch refuses every new action of an organisation at once and revokes the tokens already issued.",
  "every change is proposed, tested, and reviewed by a separate reviewer before it merges, and samples are audited after. Design decisions are recorded in writing.",
  "keeping payments within spending limits",
];

const gone = [
  /verified proof/i,
  /what they actually did/i,
  /checks the result itself and issues/i,
  /reads back the outcome itself and marks/i,
  /not relying on the agent's own word/i,
  /stops all agents/i,
  /tested by an independent tester/i,
  /audited before release/i,
  /Every design decision is recorded/i,
  /spending limits safely/i,
];

describe("FAQ claims (C9 8060922646)", () => {
  it("the hero gives a receipt, verified only where Levyrail can read the result back", () => {
    expect(visible).toContain(
      "Levyrail lets you approve what your AI agents do before they act, and gives you a receipt of what they did after, verified where Levyrail can read the result back.",
    );
  });

  it.each(both)("says it the same in the JSON-LD and the visible text: %s", (s) => {
    expect(answers).toHaveLength(9);
    expect(ld).toContain(s);
    expect(visible).toContain(s);
  });

  it.each(gone)("no longer says %s", (re) => {
    expect(ld).not.toMatch(re);
    expect(visible).not.toMatch(re);
    expect(html).not.toMatch(re);
  });
});
