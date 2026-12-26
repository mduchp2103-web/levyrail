import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionDetail } from "../src/ActionDetail.js";
import { createFakeApi } from "../src/fake-api.js";
import type { ActionReceipt } from "../src/levyrail-api.js";
import { ReceiptPage } from "../src/Receipt.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, SITE_A, SITE_B, twoOrgs } from "./fixtures.js";

/**
 * Audit R10-F2: a WordPress publish named its site only by its UUID. The receipt's `cms_post`
 * target carries the site's public host when it has one (the contract's optional `host`, filled by
 * the server); the approval page now names that host first, with the id beside it, and the
 * receipt's one "Target" line names it too. Without a host, the id is labelled "Site id", never
 * "Site", so it is not read as the site's name (C12 on #2581). Two orgs.
 */
afterEach(cleanup);

/** Org's fake, with its receipt's `cms_post` target given `host` (or left as it is). */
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
const term = (name: string) =>
  screen.queryByText(name, { selector: "dt" })?.nextElementSibling?.textContent;

describe("R10-F2: the approval page names the site by its host first", () => {
  it("org A: the host, then the site id", async () => {
    render(<ActionDetail api={api(ORG_A, "shop-a.example")} id={ACTION_A1} />);
    await screen.findByText("Site id", { selector: "dt" });
    expect(term("Site")).toBe("shop-a.example");
    expect(term("Site id")).toBe(SITE_A);
    expect(term("Post")).toBe("42");
  });

  it("org B: its own host and id; nothing of org A's", async () => {
    render(<ActionDetail api={api(ORG_B, "shop-b.example")} id={ACTION_B1} />);
    await screen.findByText("Site id", { selector: "dt" });
    expect(term("Site")).toBe("shop-b.example");
    expect(term("Site id")).toBe(SITE_B);
    expect(document.body.textContent).not.toContain("shop-a.example");
    expect(document.body.textContent).not.toContain(SITE_A);
  });

  it("no public host: the id alone, labelled 'Site id', never 'Site' (C12)", async () => {
    render(<ActionDetail api={api(ORG_A)} id={ACTION_A1} />);
    await screen.findByText("Post", { selector: "dt" });
    expect(term("Site id")).toBe(SITE_A);
    expect(term("Site")).toBeUndefined();
  });
});

describe("R10-F2: the receipt's one Target line names the host too", () => {
  it("with a host", async () => {
    render(<ReceiptPage api={api(ORG_A, "shop-a.example")} id={ACTION_A1} />);
    await screen.findByRole("region", { name: "Execution" });
    expect(term("Target")).toBe(`site shop-a.example (id ${SITE_A}), post 42, draft version 1`);
    expect(term("Site")).toBeUndefined();
  });

  it("without a host: 'site id <uuid>', so the id is not read as the site's name (C12)", async () => {
    render(<ReceiptPage api={api(ORG_A)} id={ACTION_A1} />);
    await screen.findByRole("region", { name: "Execution" });
    expect(term("Target")).toBe(`site id ${SITE_A}, post 42, draft version 1`);
  });
});
