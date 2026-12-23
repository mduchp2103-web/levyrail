// The early access emails (ops #4, wave 1, final text of 23/12 20:10): the confirmation is signed by
// "The Levyrail team", names no person or city, asks one question and answers to dev@levyrail.com.
// The team's copy says where the request came from (utm_source or the sending page, from the
// Referer the browser already sends), on one line. No real call leaves the test.
// Two-tenant data: N/A (no tenant, nothing stored).
import { describe, expect, it } from "vitest";
import { handleEarlyAccess, source, type Env } from "../landing/functions/api/early-access.js";

const ENV: Env = { TURNSTILE_SECRET_KEY: "ts-secret", RESEND_API_KEY: "re-key" };

function run(referer?: string) {
  const sent: Record<string, unknown>[] = [];
  const impl = (url: string, init?: RequestInit): Promise<Response> => {
    if (url.includes("turnstile")) return Promise.resolve(Response.json({ success: true }));
    sent.push(JSON.parse(init?.body as string) as Record<string, unknown>);
    return Promise.resolve(new Response("{}"));
  };
  const headers: Record<string, string> = {
    "Content-Type": "application/x-www-form-urlencoded",
  };
  if (referer !== undefined) headers.Referer = referer;
  const req = new Request("https://levyrail.com/api/early-access", {
    method: "POST",
    headers,
    body: new URLSearchParams({
      email: "ana@example.com",
      consent: "yes",
      "cf-turnstile-response": "tok",
    }),
  });
  return handleEarlyAccess(req, ENV, impl).then(() => sent);
}

const CONFIRMATION = [
  "Hi,",
  "",
  "Thanks for signing up. You're on the list, and we'll write when your account is ready. Levyrail launches in January 2027 and is free during launch.",
  "",
  "One quick question: what do your AI agents do today, and how do you check that the work was really done? Just hit reply. We read every answer.",
  "",
  "If you didn't sign up, or want to be removed, reply and we'll delete your email.",
  "",
  "The Levyrail team",
  "https://levyrail.com",
].join("\n");

describe("early access emails", () => {
  it("the confirmation is the final text, names no person or city, and answers to dev@", async () => {
    const [, confirmation] = await run();
    expect(confirmation).toMatchObject({
      to: ["ana@example.com"],
      reply_to: "dev@levyrail.com",
      subject: "You're on the Levyrail early access list",
      text: CONFIRMATION,
    });
    expect(String(confirmation?.text)).not.toMatch(/Duc|Warsaw|Poland/);
  });

  it("the team's copy names the source: utm_source if the page had one, else the page", async () => {
    const [a] = await run("https://levyrail.com/early-access?utm_source=linkedin&utm_medium=post");
    expect(String(a?.text)).toContain("Source: utm_source=linkedin");
    const [b] = await run("https://levyrail.com/early-access");
    expect(String(b?.text)).toContain("Source: https://levyrail.com/early-access");
    const [c] = await run();
    expect(String(c?.text)).toContain("Source: (unknown)");
  });

  it("the source is one line of at most 200 characters", () => {
    const long = new Request("https://levyrail.com/api/early-access", {
      headers: { Referer: `https://levyrail.com/early-access?x=${"a".repeat(400)}` },
    });
    expect(source(long)).toHaveLength(200);
    const odd = new Request("https://levyrail.com/", { headers: { Referer: "not a url" } });
    expect(source(odd)).toBe("not a url");
  });
});
