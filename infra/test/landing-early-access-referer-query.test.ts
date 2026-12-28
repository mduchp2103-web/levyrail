// R8-7 (C11): without a utm_source the team's mail named the whole Referer, query string included.
// A query can carry a token or another person's address, so only the page is named. Two tenants:
// N/A (a mail's text, no tenant data).
import { describe, expect, it } from "vitest";
import { source } from "../landing/functions/api/early-access.js";

const from = (referer: string) =>
  source(new Request("https://levyrail.com/api/early-access", { headers: { Referer: referer } }));

describe("the source of an early-access mail (R8-7)", () => {
  it("names the page, never its query or fragment", () => {
    expect(from("https://levyrail.com/early-access?token=secret&email=a@b.example#frag")).toBe(
      "https://levyrail.com/early-access",
    );
  });
  it("a utm_source still wins, and nothing else of the query is shown", () => {
    expect(from("https://levyrail.com/early-access?utm_source=linkedin&token=secret")).toBe(
      "utm_source=linkedin",
    );
  });
  it("a Referer that is not a URL is shown as it came, on one line", () => {
    expect(from("not a url")).toBe("not a url");
  });
});
