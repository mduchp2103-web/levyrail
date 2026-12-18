// docs/connectors/mailchimp.md §6: the receipt of a Mailchimp connector action says only what the
// contract allows. The provider `mailchimp` and its one type are the only new values (every code
// the type uses already exists); the published OpenAPI carries it wherever it carries the connector
// evidence providers.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { mailchimpCreateCampaignAdapter } from "../../packages/connectors-verified/src/index.js";
import {
  CONNECTOR_PROVIDERS,
  CONNECTOR_TYPE_PROVIDER,
} from "../../packages/contracts/src/api/index.js";
import { describe, expect, it } from "vitest";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const openapi: unknown = JSON.parse(readFileSync(join(root, "apps/api/openapi.json"), "utf8"));

/** Every `enum` array of the document that holds `member`. */
function enumsWith(node: unknown, member: string, found: string[][] = []): string[][] {
  if (Array.isArray(node)) for (const x of node) enumsWith(x, member, found);
  else if (typeof node === "object" && node !== null) {
    for (const [k, v] of Object.entries(node)) {
      if (k === "enum" && Array.isArray(v) && v.includes(member)) found.push(v as string[]);
      else enumsWith(v, member, found);
    }
  }
  return found;
}

describe("Mailchimp in the receipt contract", () => {
  it("the provider list gains mailchimp after teams and keeps the earlier ones in order", () => {
    // Not an exact prefix: a later provider joins the list without an edit of this test.
    const list: readonly string[] = CONNECTOR_PROVIDERS;
    expect(list.slice(0, 9)).toEqual([
      "stripe",
      "shopify",
      "notion",
      "slack",
      "webflow",
      "search_console",
      "discord",
      "bluesky",
      "teams",
    ]);
    expect(list.indexOf("mailchimp")).toBeGreaterThan(list.indexOf("teams"));
  });

  it("maps only mailchimp.create_campaign to mailchimp, which the adapter verifies", () => {
    const mine = Object.entries(CONNECTOR_TYPE_PROVIDER).filter(([, p]) => p === "mailchimp");
    expect(mine).toEqual([["mailchimp.create_campaign", "mailchimp"]]);
    expect(mailchimpCreateCampaignAdapter.types).toEqual(["mailchimp.create_campaign"]);
    // the campaign is read back, never sent: no send type is mapped (spec §1)
    expect(CONNECTOR_TYPE_PROVIDER).not.toHaveProperty("mailchimp.send_campaign");
  });

  it("every published list of connector providers has mailchimp", () => {
    const lists = enumsWith(openapi, "search_console");
    expect(lists.length).toBeGreaterThan(0);
    for (const list of lists) expect(list).toContain("mailchimp");
  });
});
