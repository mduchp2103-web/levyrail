// ADR-038 §8 A1 (proposed): a check asked by an agent with its key. The request has no Turnstile
// token; the answer has the public page's address once VERIFIED and never the salt or the secret,
// so nothing that withdraws or recomputes a check can reach a model's transcript.
import { describe, expect, it } from "vitest";
import { AgentPublicCheckRequest, AgentPublicCheckResult } from "../src/api/index.js";

const ok = (s: { safeParse: (v: unknown) => { success: boolean } }, v: unknown) =>
  s.safeParse(v).success;
const SECRET = "A".repeat(42) + "w";
const PUBLIC_ID = "A".repeat(21) + "Q";
const body = { url: "https://example.com/news/launch", contains: "We launched on 28 December" };
const verified = {
  verification_id: "0194f0c2-7b1a-7cc0-8a3e-1f2d3c4b5a69",
  public_id: PUBLIC_ID,
  state: "done",
  verdict: "VERIFIED",
  code: null,
  retention_until: "2027-03-28T04:00:00Z",
  page_url: `https://levyrail.example.org/c/${PUBLIC_ID}`,
};

describe("ADR-038 §8 A1: the request of an agent", () => {
  it("takes url and contains under §2.3's rules", () => {
    expect(ok(AgentPublicCheckRequest, body)).toBe(true);
    expect(ok(AgentPublicCheckRequest, { ...body, url: "http://example.com/a" })).toBe(false);
    expect(ok(AgentPublicCheckRequest, { ...body, contains: "too short" })).toBe(false);
  });

  it.each([
    ["turnstile_token", { turnstile_token: "t" }],
    ["an org", { org_id: "0194f0c2-7b1a-7cc0-8a3e-1f2d3c4b5a69" }],
    ["an account", { account: "a" }],
  ])("refuses %s", (_, extra) => {
    expect(ok(AgentPublicCheckRequest, { ...body, ...extra })).toBe(false);
  });
});

describe("ADR-038 §8 A1: the answer to an agent", () => {
  it("takes a VERIFIED answer with its page", () => {
    expect(ok(AgentPublicCheckResult, verified)).toBe(true);
  });

  it("has a page exactly when VERIFIED", () => {
    expect(ok(AgentPublicCheckResult, { ...verified, page_url: null })).toBe(false);
    const reading = { ...verified, state: "reading", verdict: null, code: null };
    expect(ok(AgentPublicCheckResult, { ...reading, page_url: null })).toBe(true);
    expect(ok(AgentPublicCheckResult, reading)).toBe(false);
    const mismatch = { ...verified, verdict: "MISMATCH", code: "text" };
    expect(ok(AgentPublicCheckResult, { ...mismatch, page_url: null })).toBe(true);
    expect(ok(AgentPublicCheckResult, mismatch)).toBe(false);
  });

  it("keeps each verdict's code", () => {
    expect(ok(AgentPublicCheckResult, { ...verified, code: "text" })).toBe(false);
    const unverifiable = { ...verified, verdict: "UNVERIFIABLE", page_url: null };
    expect(ok(AgentPublicCheckResult, { ...unverifiable, code: "timeout" })).toBe(true);
    expect(ok(AgentPublicCheckResult, { ...unverifiable, code: null })).toBe(false);
  });

  it("refuses a page that is not an address", () => {
    expect(ok(AgentPublicCheckResult, { ...verified, page_url: "not a url" })).toBe(false);
  });

  it.each([
    ["the salt", { salt: SECRET }],
    ["the secret", { check_secret: SECRET }],
  ])("never carries %s", (_, extra) => {
    expect(ok(AgentPublicCheckResult, { ...verified, ...extra })).toBe(false);
  });
});
