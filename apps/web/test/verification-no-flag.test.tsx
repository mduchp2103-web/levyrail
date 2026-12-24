import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { titleOf } from "../src/page-title.js";

/**
 * `/v/<id>` needs no build flag (coordinator 8014000909/8014087799, option 1): R1 is on main, so the
 * page always exists and asks the route, which answers 503 until the hash key is set and 404 for an
 * unknown id. Nothing for the maintainer to type, and no silent "off" on a missing value.
 */
afterEach(() => {
  vi.unstubAllEnvs();
});

const ID = "0b8f2c1e-1111-4222-8333-444455556666";

describe("/v/<id> without VITE_VERIFICATIONS", () => {
  it("is titled as a verification, with no flag set", () => {
    vi.stubEnv("VITE_VERIFICATIONS", "");
    expect(titleOf(`/v/${ID}`)).toBe("Verification · Levyrail");
  });

  it("no source file reads the flag any more", () => {
    for (const file of ["verification.ts", "App.tsx", "page-title.ts"]) {
      const src = readFileSync(join(import.meta.dirname, "..", "src", file), "utf8");
      expect(src).not.toContain("VITE_VERIFICATIONS");
      expect(src).not.toContain("verificationsOn");
    }
  });
});
