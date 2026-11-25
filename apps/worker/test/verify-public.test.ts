// LEV-003c: the public_url check (ADR-001 §8, ADR-001b, ADR-001c §3–§4) against wordpress-fake
// behind a local HTTPS front, two sites. Fake modes of #100 are replaced by front routes.
import { startWordPressFake } from "@levyrail/wordpress-fake";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkPublicPage, classifyAddress } from "../src/verify/index.js";
import { fakeHttpCms } from "./fake-http.js";
import { startHttpsSite, testLookup } from "./https-site.js";

let fake: Awaited<ReturnType<typeof startWordPressFake>>;
let front: Awaited<ReturnType<typeof startHttpsSite>>;
const DEV = { LEVYRAIL_ENV: "development" };
const sites = {
  "site-a": { siteId: "a", host: "a.example", username: "tech-a", password: "pwa" },
  "site-b": { siteId: "b", host: "b.example", username: "tech-b", password: "pwb" },
};
const ref = (id: "site-a" | "site-b") => ({ id, baseUrl: "https://x", credentialRef: id });

beforeAll(async () => {
  fake = await startWordPressFake({
    sites: [
      { id: "a", username: "tech-a", applicationPassword: "pwa", posts: [{ id: 1 }, { id: 2 }] },
      { id: "b", username: "tech-b", applicationPassword: "pwb", posts: [{ id: 1 }] },
    ],
  });
  front = await startHttpsSite(fake.siteUrl("a").replace(/\/a$/, ""), {
    "a.example": "a",
    "b.example": "b",
  });
  const cms = fakeHttpCms(fake, sites, front.url);
  await cms.publishPost(ref("site-a"), { postId: "1", title: "Hello & <world>", content: "Body" });
  await cms.publishPost(ref("site-b"), { postId: "1", title: "Other site", content: "Body" });
});
afterAll(async () => {
  await front.close();
  await fake.close();
});

const opts = (over: Record<string, unknown> = {}) => ({
  allowedHosts: new Set(["a.example", "b.example", "linklocal.example", "private.example"]),
  devPrivateHosts: new Set(["a.example", "b.example", "linklocal.example"]),
  ca: front.ca,
  lookup: testLookup,
  env: DEV,
  ...over,
});
const now = () => new Date("2027-03-04T10:00:00Z");
const check = (
  path: string,
  host = "a.example",
  over: Record<string, unknown> = {},
  title = "Hello & <world>",
) => checkPublicPage(front.url(host, path), { postId: "1", title }, opts(over), now);

describe("public_url", () => {
  it("marker and title of this post → pass, address_class dev_allowed (both sites)", async () => {
    const a = await check("/published/1/");
    expect([a.result, a.addressClass]).toEqual(["pass", "dev_allowed"]);
    expect(a.evidence).toMatchObject({
      markers: { postid_class: true, title: true },
      http_status: 200,
    });
    const b = await check("/published/1/", "b.example", {}, "Other site");
    expect(b.result).toBe("pass");
  });

  it("a loopback answer without the dev allowance, or outside development, is blocked", async () => {
    for (const over of [
      { devPrivateHosts: new Set() },
      { env: { LEVYRAIL_ENV: "staging" }, ca: undefined },
    ]) {
      const r = await check("/published/1/", "a.example", over);
      expect([r.result, r.evidence.error]).toEqual(["unknown", "blocked_address"]);
    }
    const p = await check("/published/1/", "private.example");
    expect(p.evidence.error).toBe("blocked_address");
  });

  it("link-local stays blocked even for a development host", async () => {
    const r = await check("/published/1/", "linklocal.example");
    expect([r.result, r.evidence.error]).toEqual(["unknown", "blocked_address"]);
  });

  it("a host off the allowlist is blocked; the fake's foreign redirect too", async () => {
    const r = await check("/published/1/", "a.example", { allowedHosts: new Set(["b.example"]) });
    expect(r.evidence.error).toBe("blocked_host");
    fake.setPublicMode("a", "foreign-redirect");
    try {
      const f = await check("/published/1/");
      expect([f.result, f.evidence.error]).toEqual(["unknown", "blocked_host"]);
    } finally {
      fake.setPublicMode("a", "normal");
    }
  });

  it("more than 3 redirects → unknown redirect_limit; a redirect to http:// → blocked", async () => {
    const r = await check("/redirect-chain/0");
    expect([r.result, r.evidence.error]).toEqual(["unknown", "redirect_limit"]);
    expect((r.evidence.redirects as unknown[]).length).toBe(4);
    const h = await check("/to-http");
    expect(h.evidence.error).toBe("blocked_host");
  });

  it("body over 2 MB → unknown too_large; no answer → unknown timeout", async () => {
    expect((await check("/big")).evidence.error).toBe("too_large");
    const t = await check("/hang", "a.example", { timeoutMs: 300 });
    expect([t.result, t.evidence.error]).toEqual(["unknown", "timeout"]);
  });

  it("missing marker or a 404 page → unknown; a marker of another post → fail", async () => {
    fake.setPublicMode("a", "missing-marker");
    try {
      const m = await check("/published/1/");
      expect([m.result, m.evidence.markers]).toEqual([
        "unknown",
        { postid_class: false, title: true },
      ]);
    } finally {
      fake.setPublicMode("a", "normal");
    }
    fake.setPublicMode("a", "not-found");
    try {
      const n = await check("/published/1/");
      expect([n.result, n.evidence.error, n.evidence.http_status]).toEqual([
        "unknown",
        "http_error",
        404,
      ]);
    } finally {
      fake.setPublicMode("a", "normal");
    }
    const o = await check("/other-marker", "a.example", {}, "Title");
    expect([o.result, o.evidence.markers]).toEqual([
      "fail",
      { postid_class: "other", title: true },
    ]);
  });

  it("evidence keeps no query, fragment or userinfo; a dev CA outside development is refused", async () => {
    const r = await checkPublicPage(
      `${front.url("a.example", "/published/1/")}?token=secret#frag`,
      { postId: "1", title: "Hello & <world>" },
      opts(),
      now,
    );
    expect(JSON.stringify(r.evidence)).not.toMatch(/secret|frag/);
    await expect(
      check("/published/1/", "a.example", { env: { LEVYRAIL_ENV: "production" } }),
    ).rejects.toThrow("dev_ca_outside_development");
  });

  it("address classes", () => {
    expect(
      [
        "8.8.8.8",
        "127.0.0.1",
        "10.1.2.3",
        "192.168.1.1",
        "169.254.169.254",
        "fe80::1",
        "::1",
        "::ffff:127.0.0.1",
        "100.64.0.1",
        "2606:4700::1",
      ].map(classifyAddress),
    ).toEqual([
      "public",
      "loopback",
      "private",
      "private",
      "link_local",
      "link_local",
      "loopback",
      "loopback",
      "reserved",
      "public",
    ]);
  });
});
