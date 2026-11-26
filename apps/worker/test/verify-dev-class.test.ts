// The dev exception is recorded on every outcome once a hop was classified, not only on the final
// pass/fail/unknown (independent review of the evidence allowlist, #128): a dev-allowed page that
// answers 404, or a redirect blocked after a dev-allowed hop, keeps address_class dev_allowed.
import { startWordPressFake } from "@levyrail/wordpress-fake";
import { afterAll, beforeAll, expect, it } from "vitest";
import { checkPublicPage } from "../src/verify/index.js";
import { startHttpsSite, testLookup } from "./https-site.js";

let fake: Awaited<ReturnType<typeof startWordPressFake>>;
let front: Awaited<ReturnType<typeof startHttpsSite>>;
const now = () => new Date("2027-03-04T10:00:00Z");

beforeAll(async () => {
  fake = await startWordPressFake({
    sites: [
      { id: "a", username: "u", applicationPassword: "p", posts: [{ id: 1 }] },
      { id: "b", username: "u", applicationPassword: "p", posts: [{ id: 1 }] },
    ],
  });
  front = await startHttpsSite(fake.siteUrl("a").replace(/\/a$/, ""), {
    "a.example": "a",
    "b.example": "b",
  });
});
afterAll(async () => {
  await front.close();
  await fake.close();
});

const opts = {
  allowedHosts: new Set(["a.example"]),
  devPrivateHosts: new Set(["a.example"]),
  lookup: testLookup,
  env: { LEVYRAIL_ENV: "development" },
};

it("a dev-allowed page that answers 404 is unknown/http_error with address class dev_allowed", async () => {
  const r = await checkPublicPage(
    front.url("a.example", "/a/no-such-page/"),
    { postId: "1", title: "T" },
    { ...opts, ca: front.ca },
    now,
  );
  expect([r.result, r.evidence.error, r.addressClass]).toEqual([
    "unknown",
    "http_error",
    "dev_allowed",
  ]);
});

it("a redirect blocked after a dev-allowed hop keeps dev_allowed; a hop never classified records none", async () => {
  const r = await checkPublicPage(
    front.url("a.example", "/to-http"),
    { postId: "1", title: "T" },
    { ...opts, ca: front.ca },
    now,
  );
  expect([r.result, r.evidence.error, r.addressClass]).toEqual([
    "unknown",
    "blocked_host",
    "dev_allowed",
  ]);
  // Blocked before any address check: nothing was classified, so no class is recorded.
  const early = await checkPublicPage(
    "https://other.example/x",
    { postId: "1", title: "T" },
    { ...opts, ca: front.ca },
    now,
  );
  expect([early.evidence.error, early.addressClass]).toEqual(["blocked_host", undefined]);
});

it("a hop's class is decided over all its addresses: order never matters, a refused hop changes nothing", async () => {
  const { classifyHop } = await import("../src/verify/public.js");
  const dev = new Set(["dev.example"]);
  const cases: [string[], string, boolean, string][] = [
    [["10.0.0.1", "169.254.169.254"], "dev.example", true, "refused"],
    [["169.254.169.254", "10.0.0.1"], "dev.example", true, "refused"],
    [["10.0.0.1", "240.0.0.1"], "dev.example", true, "refused"],
    [["93.184.216.34", "10.0.0.1"], "dev.example", true, "dev_allowed"],
    [["10.0.0.1", "93.184.216.34"], "dev.example", true, "dev_allowed"],
    [["93.184.216.34"], "dev.example", true, "public"],
    [["10.0.0.1"], "dev.example", false, "refused"], // not in development
    [["10.0.0.1"], "other.example", true, "refused"], // not a dev host
    [[], "dev.example", true, "refused"],
  ];
  for (const [addrs, host, development, want] of cases)
    expect(
      classifyHop(
        addrs.map((address) => ({ address })),
        host,
        development,
        dev,
      ),
    ).toBe(want);
});

it("on an unknown outcome after a classified hop, the evidence carries the same address class as the column", async () => {
  const r = await checkPublicPage(
    front.url("a.example", "/to-http"),
    { postId: "1", title: "T" },
    { ...opts, ca: front.ca },
    now,
  );
  expect([r.addressClass, r.evidence.address_class]).toEqual(["dev_allowed", "dev_allowed"]);
});
