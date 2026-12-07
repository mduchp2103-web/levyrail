// The Cloudflare Pages Functions of the landing page (infra/landing/functions): the early access
// form (issue #278, 7497789738 and 7498707721 items 11 and 12) and the middleware that fills in the
// Turnstile site key. No real call leaves the test: fetch is a fake that records every request.
// Two-tenant data: N/A (no tenant, nothing stored).
import { describe, expect, it, vi } from "vitest";
import { handleEarlyAccess, type Env } from "../landing/functions/api/early-access.js";
import { withSiteKey } from "../landing/functions/_middleware.js";

const ENV: Env = { TURNSTILE_SECRET_KEY: "ts-secret", RESEND_API_KEY: "re-key" };

interface Call {
  url: string;
  init: RequestInit | undefined;
}

function fakeFetch(opts: { turnstile?: boolean; mail?: boolean[]; throws?: boolean } = {}) {
  const calls: Call[] = [];
  const mail = [...(opts.mail ?? [true, true])];
  const impl = (url: string, init?: RequestInit): Promise<Response> => {
    calls.push({ url, init });
    if (opts.throws === true) return Promise.reject(new Error("network"));
    if (url.includes("turnstile"))
      return Promise.resolve(Response.json({ success: opts.turnstile ?? true }));
    return Promise.resolve(new Response("{}", { status: mail.shift() === false ? 500 : 200 }));
  };
  return { calls, impl };
}

function post(fields: Record<string, string>): Request {
  const body = new URLSearchParams(fields);
  return new Request("https://levyrail.com/api/early-access", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "CF-Connecting-IP": "203.0.113.7",
    },
    body,
  });
}

const GOOD = {
  email: "ana@example.com",
  use: "We publish blog posts for clients.",
  consent: "yes",
  "cf-turnstile-response": "tok",
};

const mails = (calls: Call[]) =>
  calls
    .filter((c) => c.url === "https://api.resend.com/emails")
    .map((c) => JSON.parse(c.init?.body as string) as Record<string, unknown>);

describe("POST /api/early-access", () => {
  it("checks Turnstile, mails the request to dev@ and a confirmation to the person, then says thanks", async () => {
    const f = fakeFetch();
    const res = await handleEarlyAccess(post(GOOD), ENV, f.impl);
    expect(res.status).toBe(303);
    expect(res.headers.get("Location")).toBe("https://levyrail.com/thanks");

    const check = f.calls[0];
    expect(check?.url).toBe("https://challenges.cloudflare.com/turnstile/v0/siteverify");
    const sent = check?.init?.body as FormData;
    expect(sent.get("secret")).toBe("ts-secret");
    expect(sent.get("response")).toBe("tok");
    expect(sent.get("remoteip")).toBe("203.0.113.7");

    const [request, confirmation] = mails(f.calls);
    expect(request).toMatchObject({
      from: "Levyrail <dev@levyrail.com>",
      to: ["dev@levyrail.com"],
      reply_to: "ana@example.com",
      subject: "Early access request: ana@example.com",
    });
    expect(request?.text).toContain("We publish blog posts for clients.");
    expect(confirmation).toMatchObject({ to: ["ana@example.com"], reply_to: "dev@levyrail.com" });
    expect(confirmation?.subject).toBe("You're on the Levyrail early access list");
    expect(f.calls[1]?.init?.headers).toMatchObject({ Authorization: "Bearer re-key" });
    expect(f.calls).toHaveLength(3);
  });

  it.each([
    ["no email", { email: "" }],
    ["not an email", { email: "ana" }],
    [
      "a second header smuggled into the address",
      { email: "ana@example.com\r\nBcc: x@evil.example" },
    ],
    ["two addresses", { email: "ana@example.com, bo@example.com" }],
    ["no consent", { consent: "" }],
    ["no Turnstile token", { "cf-turnstile-response": "" }],
  ])("refuses %s without any outside call", async (_name, change) => {
    const f = fakeFetch();
    const res = await handleEarlyAccess(post({ ...GOOD, ...change }), ENV, f.impl);
    expect(res.headers.get("Location")).toBe("https://levyrail.com/try-again");
    expect(f.calls).toHaveLength(0);
  });

  it("a filled honeypot looks like success to the bot and sends nothing", async () => {
    const f = fakeFetch();
    const res = await handleEarlyAccess(post({ ...GOOD, website: "spam.example" }), ENV, f.impl);
    expect(res.headers.get("Location")).toBe("https://levyrail.com/thanks");
    expect(f.calls).toHaveLength(0);
  });

  it("a failed Turnstile check sends no email", async () => {
    const f = fakeFetch({ turnstile: false });
    const res = await handleEarlyAccess(post(GOOD), ENV, f.impl);
    expect(res.headers.get("Location")).toBe("https://levyrail.com/try-again");
    expect(mails(f.calls)).toHaveLength(0);
  });

  it("without its keys in the environment it sends nothing and asks to try again", async () => {
    for (const env of [{}, { TURNSTILE_SECRET_KEY: "x" }, { RESEND_API_KEY: "y" }]) {
      const f = fakeFetch();
      const res = await handleEarlyAccess(post(GOOD), env, f.impl);
      expect(res.headers.get("Location")).toBe("https://levyrail.com/try-again");
      expect(f.calls).toHaveLength(0);
    }
  });

  it("when the request email is refused, no confirmation goes out and nothing is retried", async () => {
    const f = fakeFetch({ mail: [false] });
    const res = await handleEarlyAccess(post(GOOD), ENV, f.impl);
    expect(res.headers.get("Location")).toBe("https://levyrail.com/try-again");
    expect(mails(f.calls)).toHaveLength(1);
  });

  it("a lost confirmation still thanks the person: the request reached us", async () => {
    const f = fakeFetch({ mail: [true, false] });
    const res = await handleEarlyAccess(post(GOOD), ENV, f.impl);
    expect(res.headers.get("Location")).toBe("https://levyrail.com/thanks");
    expect(mails(f.calls)).toHaveLength(2);
  });

  it("a network error is not retried", async () => {
    const f = fakeFetch({ throws: true });
    const res = await handleEarlyAccess(post(GOOD), ENV, f.impl);
    expect(res.headers.get("Location")).toBe("https://levyrail.com/try-again");
    expect(f.calls).toHaveLength(1);
  });

  it("a confirmation that fails on the network still thanks the person, without a retry", async () => {
    const calls: string[] = [];
    const impl = (url: string): Promise<Response> => {
      calls.push(url);
      if (url.includes("turnstile")) return Promise.resolve(Response.json({ success: true }));
      if (calls.length === 3) return Promise.reject(new Error("network"));
      return Promise.resolve(new Response("{}"));
    };
    const res = await handleEarlyAccess(post(GOOD), ENV, impl);
    expect(res.headers.get("Location")).toBe("https://levyrail.com/thanks");
    expect(calls).toHaveLength(3);
  });

  it("an empty address variable falls back to dev@levyrail.com", async () => {
    const f = fakeFetch();
    await handleEarlyAccess(
      post(GOOD),
      { ...ENV, EARLY_ACCESS_TO: " ", EARLY_ACCESS_FROM: "" },
      f.impl,
    );
    expect(mails(f.calls)[0]).toMatchObject({
      to: ["dev@levyrail.com"],
      from: "Levyrail <dev@levyrail.com>",
    });
  });

  it("uses the addresses from the environment when they are set", async () => {
    const f = fakeFetch();
    await handleEarlyAccess(
      post(GOOD),
      { ...ENV, EARLY_ACCESS_TO: "team@levyrail.com", EARLY_ACCESS_FROM: "hello@levyrail.com" },
      f.impl,
    );
    expect(mails(f.calls)[0]).toMatchObject({
      to: ["team@levyrail.com"],
      from: "Levyrail <hello@levyrail.com>",
    });
  });

  it("keeps the agents answer to 1000 characters", async () => {
    const f = fakeFetch();
    await handleEarlyAccess(post({ ...GOOD, use: "a".repeat(5000) }), ENV, f.impl);
    const body = String(mails(f.calls)[0]?.text);
    expect(body).toContain("a".repeat(1000));
    expect(body).not.toContain("a".repeat(1001));
  });
});

describe("the middleware", () => {
  const rewriter = () => {
    const set: [string, string, string][] = [];
    let selector = "";
    let handler: { element(el: { setAttribute(n: string, v: string): void }): void } | undefined;
    const r = {
      on(sel: string, h: typeof handler & object) {
        selector = sel;
        handler = h;
        return r;
      },
      transform(res: Response) {
        handler?.element({ setAttribute: (n, v) => set.push([selector, n, v]) });
        return res;
      },
    };
    return { r, set };
  };

  it("puts the site key into the Turnstile widget of an HTML page", () => {
    const { r, set } = rewriter();
    withSiteKey(
      new Response("<p>", { headers: { "Content-Type": "text/html; charset=utf-8" } }),
      "0xKEY",
      r,
    );
    expect(set).toEqual([[".cf-turnstile", "data-sitekey", "0xKEY"]]);
  });

  it("says in the log when the site key is missing", () => {
    const { r } = rewriter();
    const logged: unknown[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => {
      logged.push(a[0]);
    });
    withSiteKey(new Response("<p>", { headers: { "Content-Type": "text/html" } }), "", r);
    spy.mockRestore();
    expect(logged).toEqual(["early-access: TURNSTILE_SITE_KEY is not set"]);
  });

  it("leaves every other response alone", () => {
    const { r, set } = rewriter();
    const res = new Response(null, { status: 303 });
    expect(withSiteKey(res, "0xKEY", r)).toBe(res);
    expect(set).toEqual([]);
  });
});
