import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

describe("the package keeps money out of JS numbers (hard rule 1)", () => {
  it("has no parseFloat, toFixed, Math rounding or Number() in src", () => {
    const dir = fileURLToPath(new URL("../src/", import.meta.url));
    const files = readdirSync(dir).filter((n) => n.endsWith(".ts"));
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      const text = readFileSync(dir + f, "utf8");
      expect(text, f).not.toMatch(/parseFloat|Math\.(round|floor|ceil|trunc)|toFixed|Number\(/);
    }
  });
});
