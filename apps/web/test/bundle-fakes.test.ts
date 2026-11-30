// @vitest-environment node
// Spec LEV-005 §3.4 (bundle scan), second part: the in-memory fakes are for tests and local
// development and must never ship, or a screen could show invented data as real. The first part
// (no secret, no server variable) is test/bundle.test.ts.
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "vite";
import { expect, it } from "vitest";

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)],
  );
}
const source = (name: string) => readFileSync(new URL(`../src/${name}`, import.meta.url), "utf8");

it("the production bundle contains the screens and none of the fakes", async () => {
  const outDir = mkdtempSync(join(tmpdir(), "levyrail-web-fakes-"));
  await build({
    root: new URL("..", import.meta.url).pathname,
    logLevel: "silent",
    build: { outDir, emptyOutDir: true },
  });
  const text = files(outDir)
    .map((f) => readFileSync(f, "utf8"))
    .join("\n");
  // The scan reads the built app: these are strings of real screens.
  for (const shown of ["Approve this version", "Stop all execution for this workspace"])
    expect(text).toContain(shown);
  // Strings that exist only in the fakes; each is checked to be in its source file first, so a
  // rename cannot turn this into a test that always passes.
  const markers: [file: string, marker: string][] = [
    ["fake-api.ts", "fake: no action"],
    ["fake-api.ts", "no per-post fee"],
    ["fake-account.ts", "fake-secret-"],
    ["dev/fake-client.ts", "FAKE DATA"],
    ["dev/fake-client.ts", "Sample workspace (fake data)"],
  ];
  for (const [file, marker] of markers) {
    expect(source(file)).toContain(marker);
    expect(text).not.toContain(marker);
  }
  expect(text).not.toMatch(/lr_(live|test)_[0-9a-z]{8}/);
}, 120_000);
