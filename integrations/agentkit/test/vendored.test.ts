// The declarations in `vendor/` are the published ones of the pinned AgentKit version, unchanged
// below their header (ADR-024 §2.1): each header names the version and the SHA-256 of the original
// file, and that version is the tested minimum of the peer range. `test/agentkit-types.ts` makes
// `tsc` check the stub of `src/agentkit.ts` against them.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
  peerDependencies: Record<string, string>;
};
const VERSION = "0.10.4";
const DIR = join(ROOT, "vendor", `agentkit-${VERSION}`);
const HEADER =
  /^\/\/ Vendored from @coinbase\/agentkit ([0-9.]+), dist\/([a-zA-Z/-]+\.d\.ts), unchanged below this header\.\n\/\/ sha256 of the original file: ([0-9a-f]{64})\n\n/;

const files = (readdirSync(DIR, { recursive: true }) as string[])
  .filter((f) => f.endsWith(".d.ts"))
  .sort();
const vendored = files.filter((f) => HEADER.test(readFileSync(join(DIR, f), "utf8")));

describe("the vendored AgentKit declarations", () => {
  it("are the pinned version, the tested minimum of the peer range", () => {
    expect(pkg.peerDependencies["@coinbase/agentkit"]).toBe(`^${VERSION}`);
  });

  it("are the three files the stub stands in for, the rest only re-exports", () => {
    expect(vendored).toEqual([
      "action-providers/actionProvider.d.ts",
      "network/types.d.ts",
      "wallet-providers/walletProvider.d.ts",
    ]);
    for (const f of files.filter((x) => !vendored.includes(x)))
      expect(readFileSync(join(DIR, f), "utf8")).toMatch(
        /^\/\/ Not vendored: .*\n(export \* from "[./a-zA-Z-]+";\n)+$/,
      );
  });

  it.each(vendored)("%s is unchanged below its header", (file) => {
    const text = readFileSync(join(DIR, file), "utf8");
    const [header, version, path, sha256] = HEADER.exec(text) ?? [];
    expect(version).toBe(VERSION);
    expect(path).toBe(file);
    const body = text.slice(header?.length ?? 0);
    expect(createHash("sha256").update(body).digest("hex")).toBe(sha256);
  });
});
