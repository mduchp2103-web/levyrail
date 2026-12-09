// Drift guard for `CSRF_READ` (apps/web/src/api.ts): the GET routes the API guards with the CSRF
// token (`signedInGate`, apps/api/src/routes/signed-in.ts: "CSRF is asked of every method"; the
// key list, apps/api/src/auth/api-keys.ts; `signedInPerson(..., { csrf: true })`) are exactly the
// reads on which the web client sends `X-CSRF-Token`. The API source is scanned, so a new guarded
// read without the client side (a `403 csrf_failed` on every load) fails here.
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createApiClient } from "../src/api.js";

const WEB = join(dirname(fileURLToPath(import.meta.url)), "..");
const API_SRC = join(WEB, "../api/src");

function tsFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory()
      ? tsFiles(join(dir, e.name))
      : e.name.endsWith(".ts") && !e.name.endsWith(".d.ts")
        ? [join(dir, e.name)]
        : [],
  );
}

/** Names in `text` of functions that ask for the CSRF token on every method. */
function csrfGuards(text: string): Set<string> {
  const names = new Set<string>();
  // The shared gate: `const signedIn = signedInGate(deps);`
  for (const m of text.matchAll(/const\s+(\w+)\s*=\s*signedInGate\(/g)) names.add(m[1] ?? "");
  // A local gate (the key routes): an arrow function whose body checks CSRF and never looks at
  // the method, so a read is checked too.
  for (const m of text.matchAll(/const\s+(\w+)\s*=\s*async\s*\([^)]*\)[^=]*=>\s*\{/g)) {
    const start = m.index + m[0].length;
    const end = text.indexOf("\n  };", start);
    const body = text.slice(start, end === -1 ? undefined : end);
    if (body.includes("csrfOk(") && !/\bmethod\b/.test(body)) names.add(m[1] ?? "");
  }
  return names;
}

type Route = { method: string; path: string; file: string; csrf: boolean };

function apiRoutes(): Route[] {
  const routes: Route[] = [];
  for (const file of tsFiles(API_SRC)) {
    const text = readFileSync(file, "utf8");
    const guards = csrfGuards(text);
    const regs = [...text.matchAll(/\bapp\.(get|post|put|patch|delete)\(\s*"([^"]+)"/g)];
    regs.forEach((m, i) => {
      const body = text.slice(m.index, regs[i + 1]?.index ?? text.length);
      const csrf =
        [...guards].some((g) => new RegExp(`\\b${g}\\(c\\)`).test(body)) ||
        /signedInPerson\(\s*c\s*,\s*deps\s*,\s*\{\s*csrf:\s*true\s*\}\s*\)/.test(body);
      routes.push({
        method: (m[1] ?? "").toUpperCase(),
        path: m[2] ?? "",
        file: relative(API_SRC, file),
        csrf,
      });
    });
  }
  return routes;
}

/** The `v1/(?:a|b|c)` alternatives of `CSRF_READ` as the web source writes it. */
function csrfReadPrefixes(): string[] {
  const src = readFileSync(join(WEB, "src/api.ts"), "utf8");
  const literal = /const CSRF_READ = \/(.+)\/;\n/.exec(src)?.[1];
  expect(literal, "CSRF_READ regex literal in apps/web/src/api.ts").toBeDefined();
  const group = /v1\\\/\(\?:([^()]+)\)/.exec(literal ?? "")?.[1];
  expect(group, "CSRF_READ lists its paths as v1\\/(?:a|b|c)").toBeDefined();
  return (group ?? "").split("|").map((p) => `/v1/${p.replace(/\\\//g, "/")}`);
}

/** Whether the web client sends `X-CSRF-Token` on `GET path`. */
async function sendsCsrfOnGet(path: string): Promise<boolean> {
  let sent: string | undefined;
  const api = createApiClient(
    (_url, init) => {
      sent = (init?.headers as Record<string, string>)["X-CSRF-Token"];
      return Promise.resolve(
        new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } }),
      );
    },
    () => "__Host-levyrail_csrf=token",
  );
  await api.request("GET", path);
  return sent === "token";
}

const concrete = (path: string) => path.replace(/:\w+/g, "00000000-0000-4000-8000-000000000000");

describe("CSRF on reads: web client and API agree (no drift)", () => {
  const routes = apiRoutes();
  const guardedGets = routes.filter((r) => r.method === "GET" && r.csrf);
  const otherGets = routes.filter((r) => r.method === "GET" && !r.csrf);

  it("the scan finds the known guarded routes (it has not gone blind)", () => {
    const guarded = (method: string, path: string) =>
      routes.some((r) => r.method === method && r.path === path && r.csrf);
    expect(guarded("GET", "/v1/api-keys")).toBe(true);
    expect(guarded("POST", "/v1/api-keys")).toBe(true);
    expect(guarded("GET", "/v1/report")).toBe(true);
    expect(guarded("GET", "/v1/connectors/accounts")).toBe(true);
    expect(guarded("POST", "/v1/policy/preview")).toBe(true);
    // A read of `signedInPerson(..., { csrf: false })` is found as unguarded.
    expect(otherGets.length).toBeGreaterThan(0);
  });

  it("every GET the API guards with CSRF gets X-CSRF-Token from the web client", async () => {
    const missing: string[] = [];
    for (const r of guardedGets) {
      for (const path of [concrete(r.path), `${concrete(r.path)}?limit=1`]) {
        if (!(await sendsCsrfOnGet(path))) missing.push(`${path} (${r.file})`);
      }
    }
    expect(missing).toEqual([]);
  });

  it("every CSRF_READ path is a GET route the API guards with CSRF", () => {
    const guardedPaths = new Set(guardedGets.map((r) => r.path));
    const prefixes = csrfReadPrefixes();
    expect(prefixes.length).toBeGreaterThan(0);
    expect(prefixes.filter((p) => !guardedPaths.has(p))).toEqual([]);
  });

  it("the client sends no CSRF token on a GET the API does not guard with it", async () => {
    const extra: string[] = [];
    for (const r of otherGets) {
      if (await sendsCsrfOnGet(concrete(r.path))) extra.push(`${r.path} (${r.file})`);
    }
    expect(extra).toEqual([]);
  });
});
