import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PUBLISH_CONFIRM } from "../src/VerificationPublicLink.js";

/**
 * ADR-032 §3.6a fixes what the publish dialog of a verification says before the person confirms.
 * The dialog's words are the ADR's quoted sentence, read from the ADR itself (its line breaks
 * folded), so the two cannot drift apart.
 */
const adr = readFileSync(join(__dirname, "../../../docs/adr/ADR-032-verify-only.md"), "utf8");

describe("the publish dialog says what ADR-032 §3.6a fixes", () => {
  it("PUBLISH_CONFIRM is the ADR's quoted sentence, word for word", () => {
    const at = adr.indexOf("**The publish dialog says this before the person confirms**");
    expect(at).toBeGreaterThan(-1);
    const quoted = /"([^"]+)"/.exec(adr.slice(at).replace(/\s*\n\s*/g, " "))?.[1];
    expect(PUBLISH_CONFIRM).toBe(quoted);
  });

  it("it names what the page lets someone work out, and promises nothing else", () => {
    expect(PUBLISH_CONFIRM).toMatch(/^Anyone with the link can see this check\./);
    expect(PUBLISH_CONFIRM).toContain("can be worked out from what the page shows");
    expect(PUBLISH_CONFIRM).not.toMatch(/private|secret|safe|hidden/i);
  });
});
