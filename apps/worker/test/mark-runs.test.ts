// ADR-001 §7: a post read back with more than 64 combining marks in a row does not match what was
// approved: a fail with its evidence, never an exception, and never seconds of work.
import { type CmsPost, cmsContentHash } from "@levyrail/contracts";
import { describe, expect, it } from "vitest";
import { restReadback } from "../src/verify/rest.js";
import { undoReadback } from "../src/verify/undo-readback.js";

const marks = `a${"\u0300\u0316".repeat(125_000)}`;
const NOW = () => new Date("2027-01-01T00:06:00Z");
const site = (org: string) => ({
  id: `0195f3a0-0000-7000-8000-0000000000${org}1`,
  baseUrl: `https://${org}.example.com`,
  credentialRef: `cms/${org}`,
});
const reader = (over: Partial<CmsPost>) => ({
  readPost: () =>
    Promise.resolve<CmsPost>({
      postId: "42",
      status: "publish",
      version: "2027-01-01T00:05:00",
      title: "Title",
      content: "Body",
      link: "https://a.example.com/?p=42",
      ...over,
    }),
});
const quick = async <T>(p: () => Promise<T>): Promise<T> => {
  const from = performance.now();
  const got = await p();
  expect(performance.now() - from).toBeLessThan(1_000);
  return got;
};

describe.each(["a", "b"])("a post with a long run of combining marks (site %s)", (org) => {
  it.each(["title", "content"])("in its %s fails the read-back of a publish", async (field) => {
    const read = (over: Partial<CmsPost>) =>
      restReadback(reader(over), site(org), "42", { title: "Title", content: "Body" }, NOW);
    expect((await read({})).outcome.result).toBe("pass");
    const { outcome } = await quick(() => read({ [field]: marks }));
    expect(outcome.result).toBe("fail");
    expect(outcome.evidence).toMatchObject({ checks: { published: true, content: false } });
  });

  it.each(["title", "content"])("in its %s fails the read-back of an undo", async (field) => {
    const token = new Date("2027-01-01T00:04:00Z");
    const read = (over: Partial<CmsPost>) => {
      const post = reader({ status: "draft", ...over });
      return undoReadback(post, site(org), "42", cmsContentHash("Title", "Body"), token, NOW);
    };
    expect((await read({})).result).toBe("pass");
    expect((await quick(() => read({ [field]: marks }))).result).toBe("fail");
  });
});
