// F13-30 (C13): the early-access form accepted any solved Turnstile token, also one solved on another
// site. The answer's host name must be the host that runs the function, and a named action ours.
// Two tenants: N/A (a mail's text, no tenant data). No real call leaves the test.
import { describe, expect, it } from "vitest";
import { handleEarlyAccess, tokenIsOurs, type Env } from "../landing/functions/api/early-access.js";

const ENV: Env = { TURNSTILE_SECRET_KEY: "ts-secret", RESEND_API_KEY: "re-key" };
const URL_OF_FUNCTION = "https://levyrail.com/api/early-access";

async function post(verdict: Record<string, unknown>) {
  const calls: string[] = [];
  const impl = (url: string): Promise<Response> => {
    calls.push(url);
    if (url.includes("turnstile")) return Promise.resolve(Response.json(verdict));
    return Promise.resolve(new Response("{}"));
  };
  const res = await handleEarlyAccess(
    new Request(URL_OF_FUNCTION, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        email: "ana@example.com",
        consent: "yes",
        "cf-turnstile-response": "tok",
      }),
    }),
    ENV,
    impl,
  );
  return {
    location: res.headers.get("Location"),
    mails: calls.filter((u) => !u.includes("turnstile")).length,
  };
}

describe("the Turnstile answer must be ours (F13-30)", () => {
  it("a token solved on our host goes on: the request and its confirmation are mailed", async () => {
    const r = await post({ success: true, hostname: "levyrail.com", action: "" });
    expect(r.location).toBe("https://levyrail.com/thanks");
    expect(r.mails).toBe(2);
  });
  it("a preview host that solved and posts on itself goes on; so does an answer without a host", async () => {
    const posted = async (host: string | undefined) => {
      const mails: string[] = [];
      const impl = (url: string): Promise<Response> => {
        if (url.includes("turnstile"))
          return Promise.resolve(
            Response.json(
              host === undefined ? { success: true } : { success: true, hostname: host },
            ),
          );
        mails.push(url);
        return Promise.resolve(new Response("{}"));
      };
      const res = await handleEarlyAccess(
        new Request("https://x.levyrail-landing.pages.dev/api/early-access", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            email: "ana@example.com",
            consent: "yes",
            "cf-turnstile-response": "tok",
          }),
        }),
        ENV,
        impl,
      );
      return { to: res.headers.get("Location"), mails: mails.length };
    };
    expect(await posted("x.levyrail-landing.pages.dev")).toEqual({
      to: "https://x.levyrail-landing.pages.dev/thanks",
      mails: 2,
    });
    expect(await posted(undefined)).toEqual({
      to: "https://x.levyrail-landing.pages.dev/thanks",
      mails: 2,
    });
  });
  it("a token solved on another host is refused and nothing is mailed", async () => {
    const r = await post({ success: true, hostname: "attacker.example", action: "" });
    expect(r.location).toBe("https://levyrail.com/try-again");
    expect(r.mails).toBe(0);
  });
  it("a token solved for another action is refused and nothing is mailed", async () => {
    const r = await post({ success: true, hostname: "levyrail.com", action: "login" });
    expect(r.location).toBe("https://levyrail.com/try-again");
    expect(r.mails).toBe(0);
  });
  it("the unit: case of the host does not matter; a host that is not text is refused", () => {
    const req = new Request(URL_OF_FUNCTION);
    expect(tokenIsOurs({ hostname: "LevyRail.com" }, req)).toBe(true);
    expect(tokenIsOurs({ hostname: "levyrail.com", action: "early-access" }, req)).toBe(true);
    expect(tokenIsOurs({ hostname: 5 }, req)).toBe(false);
    expect(tokenIsOurs({ hostname: "levyrail.com.evil.example" }, req)).toBe(false);
  });
});
