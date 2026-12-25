// The spending-limit and kill-switch guides say what main does (levyrail-ops #5, C9 8065783514):
// a wallet no person has added is refused, an empty limit is no limit of that kind (0101:53-55,
// contracts x402.ts); after the switch only actions with no report become UNKNOWN (ADR-008 :163);
// the receipt does not yet carry the reported payment details. Two-tenant data: N/A (static text).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "../..");
const read = (path: string) => readFileSync(resolve(root, path), "utf8");
const text = (page: string) =>
  read(`infra/landing/public/${page}.html`)
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");

describe("the spending-limit guide", () => {
  const t = text("ai-agent-spending-limits");

  it("refuses a wallet no person has added, and an empty limit is no limit of that kind", () => {
    expect(t).toContain(
      "A payment from a wallet that no person has added is refused. A person sets each limit, and a limit left empty means no limit of that kind. An agent key can never set or raise a limit.",
    );
    expect(t).not.toContain("A wallet with no limits set is refused.");
    expect(read("packages/db/drizzle/0101_wallet_total_bound.sql")).toContain(
      "wallet_not_registered: no person has set limits for this wallet",
    );
  });

  it("says the receipt shows the reported outcome, and the payment details come later", () => {
    expect(t).toContain(
      "The receipt shows what was approved and the outcome the agent reported. The payment details the agent reported, such as amount, payer and transaction, will be added to the receipt later. A payment is always self-reported, never verified.",
    );
  });
});

describe("the kill-switch guide", () => {
  it("marks UNKNOWN only the actions of revoked tokens that have not reported", () => {
    expect(text("ai-agent-kill-switch")).toContain(
      "Tokens already issued are revoked. Within one worker poll, each of their actions that has not reported an outcome is marked UNKNOWN for a person to review.",
    );
    expect(read("docs/adr/ADR-008-versioned-policy-and-kill-switch.md")).toContain(
      "Within one poll the worker moves each action that has no report to `UNKNOWN`",
    );
  });
});
