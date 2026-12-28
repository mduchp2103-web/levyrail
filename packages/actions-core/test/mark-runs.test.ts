// ADR-006 §2.8, ADR-001 §7: a payload with more than 64 combining marks in a row is
// `string_invalid`, and a page read back with such a text is not seen as the approved one.
import { type CmsPost, cmsPublishSnapshot } from "@levyrail/contracts";
import { describe, expect, it } from "vitest";
import {
  type AdapterContext,
  canonicalPayload,
  cmsPublishAdapter,
  evaluatePolicy,
} from "../src/index.js";

const marks = (n: number) => `a${"\u0300\u0316".repeat(n / 2)}`;
const quick = async <T>(f: () => T | Promise<T>): Promise<T> => {
  const from = performance.now();
  const got = await f();
  expect(performance.now() - from).toBeLessThan(1_000);
  return got;
};

describe("a payload with a long run of combining marks", () => {
  it.each([
    ["a string", { a: { b: [marks(250_000)] } }, "$.a.b[0]"],
    ["marks that NFC makes more of", { a: `a${"\u0344".repeat(40)}` }, "$.a"],
  ])("%s is string_invalid", async (_name, payload, path) => {
    await quick(() => {
      expect(() => canonicalPayload(payload)).toThrow(
        expect.objectContaining({ code: "string_invalid", path }) as Error,
      );
    });
  });

  it("a key is string_invalid", () => {
    expect(() => canonicalPayload({ [marks(66)]: 1 })).toThrow(
      expect.objectContaining({ code: "string_invalid" }) as Error,
    );
  });

  it("a run of 64 is taken, in NFC, and passes again", () => {
    const once = canonicalPayload({ [marks(64)]: marks(64), b: `a${"\u0344".repeat(32)}` });
    expect(once).toEqual({
      [marks(64).normalize("NFC")]: marks(64).normalize("NFC"),
      b: `a${"\u0344".repeat(32)}`.normalize("NFC"),
    });
    expect(canonicalPayload(once)).toEqual(once);
  });
});

it.each(["a", "b"])("a page read back with one is not seen (org %s)", async (org) => {
  const { snapshot } = cmsPublishSnapshot({
    org_id: `0195f3a0-0000-7000-8000-00000000000${org}`,
    agent_id: "0195f3a0-0000-7000-8000-0000000000c1",
    site_id: `0195f3a0-0000-7000-8000-0000000000${org}1`,
    post_id: "42",
    draft_version: "2027-01-01T00:00:00",
    title: "Title",
    content: "Body",
    expires_at: "2027-01-02T00:00:00.000Z",
  });
  const read = (content: string) => {
    const post: CmsPost = {
      postId: "42",
      status: "publish",
      version: "2027-01-01T00:05:00",
      title: "Title",
      content,
      link: "https://a1.example.com/?p=42",
    };
    const site = { id: snapshot.site_id, baseUrl: "https://a1.example.com", credentialRef: "c" };
    const ctx = {
      org_id: snapshot.org_id,
      snapshot,
      ports: { cms_site: site, cms_reader: { readPost: () => Promise.resolve(post) } },
    } as unknown as AdapterContext;
    return cmsPublishAdapter.observe_result?.(ctx);
  };
  expect(await read("Body")).toMatchObject({ kind: "present" });
  expect(await quick(() => read(marks(250_000)))).toMatchObject({ kind: "not_seen" });
});

it("an address whose path hides one behind escapes matches no prefix, and quickly", async () => {
  const run = (path: string) => {
    const document = {
      schema: "levyrail.policy.v1",
      default: "REQUIRE_APPROVAL",
      rules: [
        {
          id: "r",
          effect: "ALLOW",
          when: {
            action_type: ["http.request"],
            target: { url_prefixes: ["https://a.example/p"] },
          },
        },
      ],
    };
    const url = `https://a.example/p/${path}`;
    return evaluatePolicy(document, {
      action_type: "http.request",
      estimate: { state: "known", amount_micros: "0", currency: "USD", basis: "customer_estimate" },
      target: { host: "a.example", url },
      now: new Date("2027-01-01T00:00:00Z"),
    });
  };
  expect(run("x").decision).toBe("ALLOW");
  expect(run(`q${"%CC%81".repeat(64)}`).decision).toBe("ALLOW");
  expect(run(`q${"%CC%81".repeat(65)}`).decision).not.toBe("ALLOW");
  const long = `q${"%CC%80%CC%96".repeat(5_000)}`;
  expect((await quick(() => run(long))).decision).not.toBe("ALLOW");
});
