import { describe, expect, it } from "vitest";
import { connectBackedByList, connectResultOf, connectResultOwner } from "../src/connectors.js";

const A = ["org-a", "user-a"] as const;

describe("the owner of a connect result", () => {
  it("is one object per org and user", () => {
    expect(connectResultOwner(...A)).toBe(connectResultOwner(...A));
    expect(connectResultOwner("org-b", "user-a")).not.toBe(connectResultOwner(...A));
    expect(connectResultOwner("org-a", "user-b")).not.toBe(connectResultOwner(...A));
    // The separator cannot make two different pairs one.
    expect(connectResultOwner("org:a", "user")).not.toBe(connectResultOwner("org", "a:user"));
  });
});

describe("a connected address backed by the list", () => {
  const result = connectResultOf("?connected=notion");
  const live = { provider: "notion", revoked_at: null };
  it("needs a live account of that provider", () => {
    if (result === null) throw new Error("no result");
    expect(connectBackedByList(result, [live])).toBe(true);
    expect(connectBackedByList(result, [])).toBe(false);
    expect(connectBackedByList(result, [{ provider: "woocommerce", revoked_at: null }])).toBe(
      false,
    );
    expect(
      connectBackedByList(result, [{ provider: "notion", revoked_at: "2026-12-01T00:00:00Z" }]),
    ).toBe(false);
  });
  it("is never true for an error", () => {
    const err = connectResultOf("?error=oauth_denied");
    if (err === null) throw new Error("no result");
    expect(connectBackedByList(err, [live])).toBe(false);
  });
});
