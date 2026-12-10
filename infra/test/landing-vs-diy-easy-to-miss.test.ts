// "Build vs Levyrail" (C6, #278 7601952030 item 3, 7602845182): the comparison page with an in-house
// build adds what is easy to miss: the agent should not grade its own work, a receipt per action,
// keeping each client's data apart and keeping checks working. The pinned phrases are true at launch:
// VERIFIED only from Levyrail's own read with stored evidence (hard rule 6); the tenant comes from
// the credential and the database enforces it with row-level security (hard rules 2 and 16).
// The table and the other sections stay pinned by landing-vs-diy.test.ts.
// Two-tenant data: N/A (static text).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const html = readFileSync(
  resolve(import.meta.dirname, "../landing/public/levyrail-vs-building-it-yourself.html"),
  "utf8",
);
const section = (/id="easy-to-miss"[\s\S]*?(?=<h2)/.exec(html)?.[0] ?? "")
  .replace(/<[^>]+>/g, " ")
  .replace(/&#x27;|&#39;/g, "'")
  .replace(/\s+/g, " ");

describe("/levyrail-vs-building-it-yourself: what is easy to miss", () => {
  it("sits between what you take on and the table", () => {
    const at = ['id="cost"', 'id="easy-to-miss"', 'id="compare"'].map((s) => html.indexOf(s));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });

  it("names the four points, each in a true sentence", () => {
    for (const s of [
      "An agent should not grade its own work.",
      "the result is self-reported by your agent, not checked, or unknown. It never says verified.",
      "or that the cost is still pending",
      "so a bug in the application cannot show one workspace the data of another",
      "A receipt someone else can read.",
      "the workspace comes from the API key, never from what the agent sends",
      "Levyrail maintains the checks it offers; you keep your rules up to date.",
    ])
      expect(section).toContain(s);
  });

  it("claims no certification, number or customer, and names no system as checked", () => {
    expect(section).not.toMatch(
      /compliant|certified|guarantee|\d|trusted by|many teams|Shopify|Notion|Stripe|Slack/i,
    );
  });
});
