// The first thing a newcomer's agent does is a check at the source, with no policy and no approval
// (docs/debut/install-spec.md §3.1 item 4); the proposal comes second, for a workspace that has
// nothing connected yet. Checks of the TEXT, like install-prompt.test.ts.
import { describe, expect, it } from "vitest";
import { installPrompt, VERIFY_TOOLS } from "../src/install-prompt.js";

const prompt = (dashboardUrl: string) =>
  installPrompt({
    endpoint: "https://mcp.example.com/mcp",
    key: "lr_live_abcd1234_" + "k".repeat(43),
    dashboardUrl,
  });
const text = prompt("https://app.example.com/");
const at = (s: string) => {
  expect(text).toContain(s);
  return text.indexOf(s);
};

it("links the receipt also from an address without its last slash", () => {
  expect(prompt("https://app.example.com")).toContain(
    "in place of ID: https://app.example.com/v/ID\n",
  );
});

describe("the install prompt starts with a check", () => {
  it("names the two verify tools, before the others", () => {
    expect([...VERIFY_TOOLS]).toEqual(["verify", "get_verification"]);
    expect(text).toContain("Tools it gives you: verify, get_verification, propose_action");
  });

  it("asks for the check before the proposal, and for the proposal only without one", () => {
    expect(at("type notion.create_page")).toBeLessThan(at("custom.hello"));
    expect(text).toMatch(/with no policy and no approval/);
    expect(text).toMatch(/4\. Only if you could not do step 3/);
  });

  it("writes nothing before the person says where, and never twice", () => {
    expect(text).toMatch(/wait for my answer/);
    expect(text).toMatch(/one that Levyrail's Notion\s+connection can read/); // else NOT_FOUND for a page that exists
    expect(text).toMatch(/do not make the page again/i);
  });

  it("says what verify needs, and that only VERIFIED is a yes", () => {
    for (const s of ["object_id", "since", '"title":"Levyrail test"', '"parent":{"page_id":"'])
      expect(text).toContain(s);
    expect(text).toMatch(/only VERIFIED means/i);
  });

  it.each(["https://app.example.com/", "https://b.example.net/", "http://localhost:5173/"])(
    "links the Connections page of the dashboard it was copied from (%s)",
    (origin) => {
      expect(prompt(origin)).toContain(`my Connections page: ${origin}connections`);
      // the owner's page of a verification, from where the receipt is published and packed
      expect(prompt(origin)).toContain(`in place of ID: ${origin}v/ID\n`);
    },
  );
});
