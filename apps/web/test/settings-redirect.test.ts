// Walk 8, W8-10: a typed `/settings` led to "Page not found". It now goes to Settings' first page,
// General, keeping the query and hash; the Settings pages themselves stay current paths.
import { describe, expect, it } from "vitest";
import { GENERAL_PATH, redirectFor } from "../src/routes.js";

describe("/settings", () => {
  it("goes to General, with the query and hash carried over", () => {
    expect(redirectFor("/settings", "", "")).toBe(GENERAL_PATH);
    expect(redirectFor("/settings", "?org=b", "#usage")).toBe(`${GENERAL_PATH}?org=b#usage`);
  });

  it("leaves the Settings pages where they are", () => {
    expect(redirectFor(GENERAL_PATH, "", "")).toBeNull();
    expect(redirectFor("/settings/api-keys", "", "")).toBeNull();
  });
});
