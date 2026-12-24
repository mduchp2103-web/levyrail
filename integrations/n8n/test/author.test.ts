// The manifest names a public contact address: n8n's scanner (`valid-author`) wants one, and the
// address is the maintainer's (ops #4, 24/12). A separate file: package.test.ts is a merged test.
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

describe("the author of the package", () => {
  it("is Levyrail with the public contact address of the project", async () => {
    const manifest = JSON.parse(
      await readFile(new URL("../package.json", import.meta.url), "utf8"),
    ) as { author: { name: string; email: string } };
    expect(manifest.author).toEqual({ name: "Levyrail", email: "dev@levyrail.com" });
  });
});
