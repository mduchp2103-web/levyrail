// @vitest-environment node
// Spec LEV-005 §3.4: the build output contains no secret. Builds once with secrets present in
// the environment and checks that none of them, and no server-only variable name, is in dist/.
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

it("the production bundle carries no secret and no server variable", async () => {
  const secrets = {
    LEVYRAIL_SESSION_SECRET: "session-secret-canary-3f9a",
    LEVYRAIL_API_KEY_PEPPER: "pepper-canary-77b1",
    LEVYRAIL_TURNSTILE_SECRET: "turnstile-secret-canary-0c2e",
    LEVYRAIL_CRED_DEMO: "wp-app-password-canary-91d4",
    ANTHROPIC_API_KEY: "sk-ant-canary-5e6f",
  };
  const names = [...Object.keys(secrets), "VITE_TURNSTILE_SITE_KEY"];
  const before = new Map(names.map((n) => [n, process.env[n]]));
  Object.assign(process.env, secrets, { VITE_TURNSTILE_SITE_KEY: "public-site-key" });
  const outDir = mkdtempSync(join(tmpdir(), "levyrail-web-"));
  try {
    await build({
      root: new URL("..", import.meta.url).pathname,
      logLevel: "silent",
      build: { outDir, emptyOutDir: true },
    });
  } finally {
    for (const [n, v] of before)
      if (v === undefined) Reflect.deleteProperty(process.env, n);
      else process.env[n] = v;
  }
  const text = files(outDir)
    .map((f) => readFileSync(f, "utf8"))
    .join("\n");
  expect(text).toContain("Levyrail"); // the scan does read the built app
  for (const value of Object.values(secrets)) expect(text).not.toContain(value);
  for (const pattern of [
    /LEVYRAIL_CRED/,
    /LEVYRAIL_[A-Z_]*SECRET/,
    /lr_(live|test)_[0-9a-z]{8}_/,
    /sk-ant-/,
  ])
    expect(text).not.toMatch(pattern);
}, 120_000);
