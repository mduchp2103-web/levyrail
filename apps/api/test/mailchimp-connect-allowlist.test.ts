// Guard 2 for the connect-time read (docs/connectors/mailchimp.md §5 guard 2; spec §6.6g): the
// outbound code of the Mailchimp connect makes one GET of one fixed path with one fixed query, and
// nothing in it can make another kind of call. A source scan, so a change that adds a write, a
// second call or a second host fails here before any network is involved. The behaviour (method,
// host, path and query on the wire, and no call for a key of another form) is pinned in
// `mailchimp-connect.pg.test.ts` and `mailchimp-checks.test.ts`.
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const DIR = join(dirname(fileURLToPath(import.meta.url)), "../src/mailchimp-connect");
const sources = readdirSync(DIR)
  .filter((f) => f.endsWith(".ts"))
  .map((f) => [f, readFileSync(join(DIR, f), "utf8")] as const);
/** The code without comments, so that prose may name what the code must not do. */
const code = (text: string) =>
  text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/\s\/\/.*$/gm, "");

it("the module has files, and the only outbound call is one bounded GET", () => {
  expect(sources.map(([f]) => f).sort()).toEqual(["checks.ts", "routes.ts"]);
  const calls = sources.flatMap(([f, t]) =>
    [...code(t).matchAll(/\b(boundedGet|fetch|request|http\.request|https\.request)\(/g)].map(
      (m) => `${f}:${m[1] ?? ""}`,
    ),
  );
  expect(calls).toEqual(["checks.ts:boundedGet"]);
});

it("no write verb, no second path and no other host is written in the module", () => {
  for (const [f, t] of sources) {
    const c = code(t);
    expect(c, f).not.toMatch(/["'`](POST|PUT|PATCH|DELETE)["'`]/);
    expect(c, f).not.toMatch(/method\s*:/);
    expect(c, f).not.toMatch(/\.api\.mailchimp\.com\/(?!3\.0\/\?fields=account_id)/);
  }
  const checks = code(sources.find(([f]) => f === "checks.ts")?.[1] ?? "");
  // One URL, built from the key's data center and a fixed path and query.
  expect(checks.match(/\/3\.0\/\?fields=account_id/g)).toHaveLength(1);
  expect(checks.match(/\/3\.0\//g)).toHaveLength(1);
  expect(checks).toContain("allowedHosts: new Set([host])");
  expect(checks).toContain("maxRedirects: 0");
});

it("the route reads nothing from the request but the body and the session, and never sets a port or a private host", () => {
  const route = code(sources.find(([f]) => f === "routes.ts")?.[1] ?? "");
  // The network of the read is the deployment's, never a request's.
  expect(route).not.toMatch(/devPort|devPrivateHosts\s*:\s*new Set\(\[/);
  expect(route).not.toMatch(
    /process\.env|c\.req\.(header|query|param)\(\s*["'](host|x-forwarded)/i,
  );
});
