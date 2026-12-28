// The same class as W2-1: a link that fails its own URL check is a refusal, never a thrown
// `TypeError: Invalid URL` (the public projection calls `safeParse` and expects one or the other).
import { describe, expect, it } from "vitest";
import { PublicReceiptV1 } from "../src/api/auth.js";

const T = "2026-12-10T10:00:00Z";
const receipt = (link: unknown, checkUrl?: unknown) => ({
  schema: "levyrail.public_receipt.v1",
  action_id: "01900000-0000-7000-8000-000000000001",
  type: "cms.publish_post",
  snapshot: { hash: "a".repeat(64) },
  target: { host: "blog.example.com", ...(link === undefined ? {} : { link }) },
  verification: {
    checks: [
      {
        check: "public_url",
        result: "pass",
        checked_at: T,
        ...(checkUrl === undefined ? {} : { url: checkUrl }),
      },
    ],
  },
});

describe("a link that is not a URL is refused, not thrown", () => {
  it.each(["a.b", "https://", "not a url", "http://blog.example.com/p"])(
    "target.link %j",
    (link) => {
      let r: ReturnType<typeof PublicReceiptV1.safeParse> | undefined;
      expect(() => {
        r = PublicReceiptV1.safeParse(receipt(link));
      }).not.toThrow();
      expect(r?.success).toBe(false);
    },
  );
  it.each(["a.b", "https://", "not a url"])("a check's url %j", (url) => {
    let r: ReturnType<typeof PublicReceiptV1.safeParse> | undefined;
    expect(() => {
      r = PublicReceiptV1.safeParse(receipt(undefined, url));
    }).not.toThrow();
    expect(r?.success).toBe(false);
  });
});
