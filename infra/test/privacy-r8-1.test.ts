// R8-1, R11-3, F16-8 (ops #2 findings table): the privacy page describes the product as it is at
// launch: every way to sign in, the people brought in, each service that receives data, the
// reservation form and what deletion keeps. Text agreed in levyrail-ops #6 (8115436065).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const html = readFileSync(resolve(__dirname, "../landing/public/privacy.html"), "utf8");
const text = html
  .replace(/<[^>]+>/g, " ")
  .replace(/&#x27;/g, "'")
  .replace(/\s+/g, " ");

describe("the privacy page describes the product (R8-1, R11-3, F16-8)", () => {
  it("names every way to sign in, and that no password is stored", () => {
    expect(text).toContain("a one-time link or a six-digit code sent to your email address");
    expect(text).toContain("with your Google or GitHub account");
    expect(text).toContain("Levyrail never receives or stores a password");
    expect(text).toContain("a keyed hash of your IP address");
  });

  it("says what is kept of clients and chat users", () => {
    expect(text).toMatch(/Your clients\. If you ask a client to confirm a receipt/);
    expect(text).toMatch(/Chat\. If you connect Slack, Telegram, Discord or Microsoft Teams/);
    expect(text).toContain("at most 300 characters");
  });

  it("lists each service that receives data", () => {
    for (const name of [
      "Render",
      "Resend",
      "Cloudflare",
      "Google, GitHub",
      "Notion and other tools you connect",
      "VIES",
      "Public networks",
    ])
      expect(text).toContain(name);
    expect(html).toContain('id="processors"');
    expect(text).toContain("no content of yours is sent to an AI model provider");
  });

  it("gives backups their periods and says deleted data leaves them only when they expire", () => {
    expect(text).toContain("Daily copies expire after 14 days, weekly copies after 8 weeks");
    expect(text).toContain("at most 8 weeks later");
  });

  it("has the section the reservation form links to", () => {
    expect(html).toContain('id="reserve"');
    expect(text).toContain("for up to 12 months");
    expect(text).toContain("We store no IP address with it");
  });

  it("says what deletion keeps, and the early-access form's referrer", () => {
    expect(text).toContain("hashes, cost amounts and a record of the request are kept");
    expect(text).toContain("the address of the page you came from");
  });

  it("names the region and the keyed hash, and nothing marked Author-only (C7 8178794889)", () => {
    expect(text).toContain("Frankfurt, Germany");
    expect(text).not.toMatch(/Author-only/);
  });
});
