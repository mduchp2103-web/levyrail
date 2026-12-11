// The /thanks page after an early-access request (C5, #278 7591032483). It names no sender address:
// the sender is the Pages variable EARLY_ACCESS_FROM (early-access@mail.levyrail.com in production),
// not dev@levyrail.com. It does not promise that the confirmation was sent either: the function
// redirects here even when the confirmation email was refused or lost (landing-function.test.ts).
// Two-tenant data: N/A (static text).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const html = readFileSync(resolve(import.meta.dirname, "../landing/public/thanks.html"), "utf8");
const main = (html.split('<main id="main"')[1] ?? "").split("</main>")[0] ?? "";
const text = main
  .replace(/<[^>]+>/g, " ")
  .replace(/&#x27;|&#39;/g, "'")
  .replace(/\s+/g, " ");

describe("the thanks page says only what is true of the early-access emails", () => {
  it("names no address the confirmation would come from", () => {
    expect(text).not.toMatch(/@/);
    expect(text).not.toMatch(/\bfrom\s+\S+@/i);
  });

  it("does not promise the confirmation was sent: it may have been lost", () => {
    expect(text).not.toMatch(/is on its way|has been sent|we sent/i);
    expect(text).toContain("Your request reached us.");
    expect(text).toContain("A short confirmation should follow by email.");
  });

  it("still says when we write again", () => {
    expect(text).toContain("We will write again when your account is ready, in January 2027.");
  });
});
