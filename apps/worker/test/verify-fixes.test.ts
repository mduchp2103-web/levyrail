// LEV-003c follow-ups from the Codex review of #110 (ADR-001c §3–§4).
import type { CmsPost, CmsReader } from "@levyrail/contracts";
import { startWordPressFake } from "@levyrail/wordpress-fake";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  bodyClassTokens,
  checkPublicPage,
  isMetadataAddress,
  restReadback,
} from "../src/verify/index.js";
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

const opts = (over: Record<string, unknown> = {}) => ({
  allowedHosts: new Set(["a.example", "metadata.example", "metadata6.example", "slow.example"]),
  devPrivateHosts: new Set(["a.example", "metadata.example", "metadata6.example", "slow.example"]),
  ca: front.ca,
  lookup: testLookup,
  env: { LEVYRAIL_ENV: "development" },
  ...over,
});

describe("identity marker", () => {
  it("only the <body> class counts; a post id mentioned in the text stays UNKNOWN", async () => {
    const r = await checkPublicPage(
      front.url("a.example", "/text-mention"),
      { postId: "1", title: "Title" },
      opts(),
      now,
    );
    expect([r.result, r.evidence.markers]).toEqual([
      "unknown",
      { postid_class: false, title: true },
    ]);
    expect(bodyClassTokens('<body class="single postid-12 x">')).toEqual([
      "single",
      "postid-12",
      "x",
    ]);
    expect(bodyClassTokens("<body data-class='postid-1'>")).toEqual([]);
    expect(bodyClassTokens("<html><p class='postid-1'></p>")).toEqual([]);
  });
});

describe("metadata addresses", () => {
  it("are refused even for a development host in development, before any request", async () => {
    expect(
      [
        "169.254.169.254",
        "169.254.170.2",
        "fd00:ec2::254",
        "100.100.100.200",
        "::ffff:169.254.169.254",
      ].map(isMetadataAddress),
    ).toEqual([true, true, true, true, true]);
    expect(isMetadataAddress("10.0.0.5")).toBe(false);
    for (const host of ["metadata.example", "metadata6.example"]) {
      const r = await checkPublicPage(
        `https://${host}:${String(front.port)}/published/1/`,
        { postId: "1", title: "T" },
        opts(),
        now,
      );
      expect([r.result, r.evidence.error]).toEqual(["unknown", "blocked_address"]);
    }
  });
});

describe("deadline", () => {
  it("a DNS lookup that never answers ends as UNKNOWN timeout within the deadline", async () => {
    const never = () => new Promise<{ address: string; family: number }[]>(() => undefined);
    const started = Date.now();
    const r = await checkPublicPage(
      "https://slow.example/x",
      { postId: "1", title: "T" },
      opts({ lookup: never, timeoutMs: 200 }),
      now,
    );
    expect([r.result, r.evidence.error]).toEqual(["unknown", "timeout"]);
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

describe("rest_readback evidence", () => {
  const site = { id: "s", baseUrl: "https://a.example", credentialRef: "r" };
  const reader = (post: Partial<CmsPost> | Error): CmsReader => ({
    readPost: () =>
      post instanceof Error ? Promise.reject(post) : Promise.resolve(post as CmsPost),
  });
  it("a read failure stores a fixed code, never the exception text", async () => {
    const r = await restReadback(
      reader(new Error("auth failed for password=hunter2")),
      site,
      "1",
      { title: "T", content: "C" },
      now,
    );
    expect([r.outcome.result, r.outcome.evidence.error]).toEqual(["unknown", "read_failed"]);
    expect(JSON.stringify(r.outcome.evidence)).not.toContain("hunter2");
  });
  it("an incomplete read-back is UNKNOWN; a stored link keeps origin and path only", async () => {
    const partial = await restReadback(
      reader({ postId: "1", status: "publish", title: "T" }),
      site,
      "1",
      { title: "T", content: "C" },
      now,
    );
    expect([partial.outcome.result, partial.outcome.evidence.error]).toEqual([
      "unknown",
      "incomplete_readback",
    ]);
    const full = await restReadback(
      reader({
        postId: "1",
        status: "publish",
        version: "v",
        title: "T",
        content: "C",
        link: "https://u:pw@a.example/p/?preview=1&token=x#f",
      }),
      site,
      "1",
      { title: "T", content: "C" },
      now,
    );
    expect(full.outcome.result).toBe("pass");
    expect(full.outcome.evidence.link).toBe("https://a.example/p/");
    expect(full.link).toBe("https://a.example/p/");
  });
});
