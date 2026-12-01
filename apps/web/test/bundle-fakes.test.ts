// @vitest-environment node
// Spec LEV-005 §3.4 (bundle scan) on the bundle that ships. Vitest runs with NODE_ENV=test, and
// a build made under it is a development build (`import.meta.env.DEV` true, React's development
// runtime). This test builds in production mode, proves that it did, and then checks that the
// in-memory fakes and the secrets of the environment are not in it. The fakes are for tests and
// local development: shipped, a screen could show invented data as real.
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build, type Plugin } from "vite";
import { expect, it } from "vitest";

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)],
  );
}
const source = (name: string) => readFileSync(new URL(`../src/${name}`, import.meta.url), "utf8");

const SECRETS = {
  LEVYRAIL_SESSION_SECRET: "session-secret-canary-71c0",
  LEVYRAIL_API_KEY_PEPPER: "pepper-canary-2d9e",
  LEVYRAIL_TURNSTILE_SECRET: "turnstile-secret-canary-b4a8",
  LEVYRAIL_CRED_DEMO: "wp-app-password-canary-6f13",
  DATABASE_URL: "postgres://canary-user:canary-password-9e2b@db.internal/levyrail",
  ANTHROPIC_API_KEY: "sk-ant-canary-5e6f",
};

it("the production bundle contains the screens, none of the fakes and no secret", async () => {
  const outDir = mkdtempSync(join(tmpdir(), "levyrail-web-prod-"));
  const modules: string[] = [];
  const record: Plugin = {
    name: "record-modules",
    generateBundle(_, bundle) {
      for (const chunk of Object.values(bundle))
        if (chunk.type === "chunk") modules.push(...Object.keys(chunk.modules));
    },
  };
  const env = { ...SECRETS, NODE_ENV: "production", VITE_LEVYRAIL_FAKE_API: "1" };
  const before = new Map(Object.keys(env).map((n) => [n, process.env[n]]));
  Object.assign(process.env, env);
  try {
    await build({
      root: new URL("..", import.meta.url).pathname,
      mode: "production",
      logLevel: "silent",
      plugins: [record],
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

  // It is the production build, and it is the real app.
  expect(text).not.toContain("jsxDEV");
  for (const shown of ["Approve this version", "Switch on: refuse new proposals and tokens"])
    expect(text).toContain(shown);
  expect(modules.some((id) => id.endsWith("/src/ActionDetail.tsx"))).toBe(true);

  // No module of a fake is in any chunk, even with the development switch set in the environment.
  expect(modules.filter((id) => /\/src\/(fake-|dev\/)/.test(id))).toEqual([]);
  // Second check by content. Each marker is first found in its source file, so a rename cannot
  // turn this into a test that always passes.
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

  for (const value of Object.values(SECRETS)) expect(text).not.toContain(value);
  for (const pattern of [
    /canary/,
    /LEVYRAIL_CRED/,
    /LEVYRAIL_[A-Z_]*(SECRET|PEPPER)/,
    /DATABASE_URL/,
    /ANTHROPIC_API_KEY/,
    /sk-ant-/,
    /lr_(live|test)_[0-9a-z]{8}/,
  ])
    expect(text).not.toMatch(pattern);
}, 120_000);
