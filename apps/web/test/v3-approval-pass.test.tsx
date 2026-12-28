import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionDetail } from "../src/ActionDetail.js";
import { createFakeApi } from "../src/fake-api.js";
import type { ActionReceipt } from "../src/levyrail-api.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, SITE_A, SITE_B, twoOrgs } from "./fixtures.js";

/**
 * Web v3, the approval page's last pass (coordinator, ops #5 8113982825, items 6–8):
 * - 6: the facts row is the same white card as the others, with no doubled edge; "Why it waits"
 *   is a card, and one reason carries no bullet;
 * - 7: the Action card leads with the site's name; the site id, post and snapshot hash sit at
 *   its end under "Technical details", closed at first, the full hash one press away;
 * - 8: on the desktop the bar's version stands left and its buttons right.
 * Two orgs.
 */
afterEach(cleanup);

const css = (file: string) =>
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "src", file), "utf8");

function api(org: string, host?: string) {
  const fake = createFakeApi(twoOrgs());
  fake.signInAs(org);
  return {
    ...fake,
    getActionReceipt: async (id: string): Promise<ActionReceipt> => {
      const r = await fake.getActionReceipt(id);
      return host !== undefined && r.target.kind === "cms_post"
        ? { ...r, target: { ...r.target, host } }
        : r;
    },
  };
}

const actionCard = () => screen.getByRole("heading", { name: "Action" }).closest(".lr-card");

describe("the approval page's Action card", () => {
  it.each([
    [ORG_A, ACTION_A1, "shop-a.example", SITE_A, "shop-b.example"],
    [ORG_B, ACTION_B1, "shop-b.example", SITE_B, "shop-a.example"],
  ])(
    "org %s: the site's name leads; ids and hash under Technical details, closed",
    async (org, id, host, site, other) => {
      render(<ActionDetail api={api(org, host)} id={id} />);
      await screen.findByTestId("snapshot-hash");
      const card = actionCard();
      expect(card).not.toBeNull();
      const first = card?.querySelector("dl > dt");
      expect(first?.textContent).toBe("Site");
      expect(first?.nextElementSibling?.textContent).toBe(host);
      const details = card?.querySelector("details.technical-details");
      expect(details).not.toBeNull();
      expect(details?.hasAttribute("open")).toBe(false);
      expect(details?.querySelector("summary")?.textContent).toBe("Technical details");
      // The full hash, the site id and the post, one press away; nothing of them above.
      expect(details?.querySelector("[data-testid=snapshot-hash]")).not.toBeNull();
      const terms = [...(details?.querySelectorAll("dt") ?? [])].map((d) => d.textContent);
      expect(terms).toEqual(["Site id", "Post", "Snapshot hash", "Offer ends"]);
      expect(details?.textContent).toContain(site);
      // It is the card's last part.
      expect(card?.querySelector(".lr-card-body")?.lastElementChild).toBe(details);
      expect(document.body.textContent).not.toContain(other);
    },
  );

  it("without a public host the site id stays in sight: it is the only name of the site", async () => {
    render(<ActionDetail api={api(ORG_A)} id={ACTION_A1} />);
    await screen.findByTestId("snapshot-hash");
    const first = actionCard()?.querySelector("dl > dt");
    expect(first?.textContent).toBe("Site id");
    expect(first?.nextElementSibling?.textContent).toBe(SITE_A);
    const terms = [...(actionCard()?.querySelectorAll("details dt") ?? [])].map(
      (d) => d.textContent,
    );
    expect(terms).toEqual(["Post", "Snapshot hash", "Offer ends"]);
  });
});

describe("Why it waits and the facts", () => {
  it.each([
    [ORG_A, ACTION_A1],
    [ORG_B, ACTION_B1],
  ])("org %s: Why it waits is a card of its own", async (org, id) => {
    render(<ActionDetail api={api(org)} id={id} />);
    const list = await screen.findByRole("list", { name: "Why it waits" });
    expect(list.closest(".lr-card")).not.toBeNull();
    expect(list.closest(".action-card")).toBeNull();
  });

  it("one reason carries no bullet; the facts are a white card without a doubled edge", () => {
    const s = css("styles.css");
    expect(s).toMatch(/\.why-waits ul:has\(> li:only-child\) \{[^}]*list-style: none;/);
    const facts = /\ndl\.approval-facts \{([^}]*)\}/.exec(s)?.[1] ?? "";
    expect(facts).toContain("background: var(--lr-color-surface);");
    // The last cell drops its edge against the card's own (as strong as the cell's rule).
    expect(s).toMatch(
      /dl\.approval-facts > div\.approval-fact:last-child \{[^}]*border-inline-end: 0;/,
    );
  });
});

describe("the desktop bar", () => {
  it("the version stands left and the buttons right", () => {
    // As strong as the bar's `.decision-bar > p { margin: 0 }`, and after it, or it loses.
    const s = css("styles.css");
    const rule = /\n\.decision-bar > \.decision-buttons \{([^}]*)\}/.exec(s);
    expect(rule?.index ?? -1).toBeGreaterThan(s.indexOf("\n.decision-bar > p {"));
    expect(rule?.[1]).toContain("margin-inline-start: auto;");
  });
});
