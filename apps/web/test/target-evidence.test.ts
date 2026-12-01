// Independent review of the V1 shapes (LEV-014): a target the page cannot show in full is unknown,
// and stored evidence has to hold something. Both are hard rule 6 / "not approved unseen".
import { describe, expect, it } from "vitest";
import { evidenced, verificationLabel } from "../src/evidence.js";
import { describeTarget, targetKnown, type ReceiptTarget } from "../src/levyrail-api.js";

const as = (t: unknown) => t as ReceiptTarget;

describe("a target that lacks what the page shows is unknown", () => {
  it.each([
    ["no kind and no fields", {}],
    ["a host and no kind", { host: "x.example" }],
    ["cms_post without a site", { kind: "cms_post", post_id: "42", draft_version: "1" }],
    ["cms_post without a post", { kind: "cms_post", site_id: "s", draft_version: "1" }],
    ["cms_post without a draft version", { kind: "cms_post", site_id: "s", post_id: "42" }],
    ["generic with a number as host", { kind: "generic", host: 7 }],
    ["generic with a number as url", { kind: "generic", url: 7 }],
    ["null", null],
  ])("%s", (_, target) => {
    expect(targetKnown(as(target))).toBe(false);
    expect(describeTarget(as(target))[0]?.[1]).toMatch(/^unknown target kind .*: not shown$/);
  });

  it.each([
    ["a site and post without kind", { site_id: "s", post_id: "42", draft_version: "1" }],
    ["cms_post", { kind: "cms_post", site_id: "s", post_id: "42", draft_version: "1" }],
    ["generic with a host", { kind: "generic", host: "api.example.com" }],
    ["generic with nothing but its kind", { kind: "generic" }],
  ])("%s is known", (_, target) => {
    expect(targetKnown(as(target))).toBe(true);
  });
});

describe("stored evidence has to hold something", () => {
  const pass = (evidence: unknown) => [{ result: "pass", evidence }];
  it.each([
    ["an empty object", {}],
    ["an array", []],
    ["a non-empty array", [1]],
    ["null", null],
    ["a string", "ok"],
  ])("%s is not evidence", (_, evidence) => {
    expect(evidenced(pass(evidence))).toBe(false);
    expect(verificationLabel("VERIFIED", pass(evidence))).toMatch(/^UNKNOWN \(/);
  });
  it("an object with content is", () => {
    expect(evidenced(pass({ fetched_at: "2026-12-01T00:00:00Z" }))).toBe(true);
    expect(verificationLabel("VERIFIED", pass({ fetched_at: "x" }))).toBe("VERIFIED");
  });
});
