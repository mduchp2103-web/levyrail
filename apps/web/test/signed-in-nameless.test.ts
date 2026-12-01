// @vitest-environment node
// #441: a user who has no display name is signed in with `display_name: null` (spec §6.2).
import { describe, expect, it } from "vitest";
import { isSignedIn } from "../src/Callback.js";

const session = (display_name: unknown) => ({
  user: { id: "u", display_name, email: "a@example.com" },
  org: { id: "o", name: "Workspace" },
  expires_at: "2026-12-10T10:00:00Z",
});

describe("isSignedIn", () => {
  it("accepts a name, and a null name", () => {
    expect(isSignedIn(session("Ada"))).toBe(true);
    expect(isSignedIn(session(null))).toBe(true);
  });
  it("still refuses a missing or non-text name", () => {
    expect(isSignedIn(session(undefined))).toBe(false);
    expect(isSignedIn(session(1))).toBe(false);
    expect(isSignedIn(session({}))).toBe(false);
  });
});
