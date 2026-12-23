// The receipt standard page (receipt-standard.html) states only what is live: signing,
// the public key list and the checks of one JWS. Anchoring stays off the page until it
// runs on production, and the page never reads "signed" as "verified".
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const PUBLIC = join(__dirname, "..", "landing", "public");
const html = readFileSync(join(PUBLIC, "receipt-standard.html"), "utf8");
const text = html
  .replace(/<[^>]+>/g, " ")
  .replace(/&nbsp;|\u00a0/g, " ")
  .replace(/\s+/g, " ");

describe("receipt standard page", () => {
  it("is in the sitemap", () => {
    const sitemap = readFileSync(join(PUBLIC, "sitemap.xml"), "utf8");
    expect(sitemap).toContain("<loc>https://levyrail.com/receipt-standard</loc>");
  });

  it("keeps signed apart from verified", () => {
    expect(text).toContain("Signed is not the same as verified.");
    expect(text).toContain("that what Levyrail recorded is true, only that Levyrail recorded it;");
  });

  it("says an unsigned receipt is not invalid, and sandbox actions are never signed", () => {
    expect(text).toContain("A receipt with no signature is unsigned, not invalid.");
    expect(text).toContain("Sandbox actions are never signed.");
  });

  it("never says a library alone checks a receipt, and gives the retired-key limit", () => {
    expect(text).not.toMatch(/Ed25519 library/i);
    expect(text).toContain("a saved copy of Levyrail's public keys and the steps below, off-line.");
    expect(text).toContain("because no signing time is signed.");
  });

  it("compares the signature with the receipt shown, and lists the signed times (C9 S1, C13 S1)", () => {
    expect(text).toContain("Compare the newest signed version with the receipt shown.");
    expect(text).toMatch(/payload_mismatch .*older_version_signed .*never counts as signed/);
    expect(text).toContain("the time the execution closed and the time of each check");
  });

  it("makes no anchoring, chain or compliance claim", () => {
    expect(text).not.toMatch(/\banchor|\bBase\b|\bSolana\b|on chain|on-chain|blockchain/i);
    expect(text).not.toMatch(/\bcomplian(t|ce) with\b|\bcertified\b|\btamper-proof\b/i);
  });

  it("links no source host and no key URL outside the well-known path", () => {
    expect(html).not.toMatch(/github\.com/i);
    expect(text).toContain("/.well-known/levyrail-receipt-keys.json");
  });
});
