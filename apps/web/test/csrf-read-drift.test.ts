// Drift guard for `CSRF_READ` (apps/web/src/api.ts): the GET routes the API guards with the CSRF
// token (`signedInGate`, apps/api/src/routes/signed-in.ts: "CSRF is asked of every method"; the
// key list, apps/api/src/auth/api-keys.ts; `signedInPerson(..., { csrf: true })`) are exactly the
// reads on which the web client sends `X-CSRF-Token`. The API source is scanned, so a new guarded
// read without the client side (a `403 csrf_failed` on every load) fails here. The scan fails
// closed: a guard written in a shape it does not know is reported, never taken as "no guard".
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

type Route = { method: string; path: string; file: string; csrf: boolean };
type Scan = { routes: Route[]; problems: string[] };
type Span = { start: number; end: number };

const ROUTE = /\bapp\.(get|post|put|patch|delete)\(\s*"([^"]+)"/g;
// The options of `signedInPerson` must be a literal `{ csrf: true|false }`, on one line or several.
const PERSON =
  /^signedInPerson\(\s*\w+\s*,\s*[\w.]+\s*,\s*\{\s*csrf:\s*(true|false)\s*,?\s*\}\s*\)/;

/** Comments blanked out (same length), so a guard named in prose is not a guard. */
function stripComments(src: string): string {
  const blank = (s: string) => s.replace(/[^\n]/g, " ");
  return src
    .replace(/\/\*[\s\S]*?\*\//g, blank)
    .replace(/(^|[ \t])\/\/.*$/gm, (m, lead: string) => lead + blank(m.slice(lead.length)));
}

/** The index just past the `}` that closes the `{` at `open`. */
function blockEnd(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "{") depth++;
    else if (text[i] === "}" && --depth === 0) return i + 1;
  }
  return text.length;
}

const within = (i: number, s: Span) => i >= s.start && i < s.end;

/**
 * The routes of one API source file, each marked with whether it asks for the CSRF token on its
 * own method, and every guard the scan cannot place. A route's body runs to the next registration,
 * so a helper after the last route counts as part of it: that can only make a route look guarded
 * (a false red here), never hide a guard. `exempt` files define a guard: their routes are still
 * classified, but a guard outside a route is not a problem there.
 */
function scanSource(file: string, source: string, exempt = false): Scan {
  const text = stripComments(source);
  const problems: string[] = [];
  const regs = [...text.matchAll(ROUTE)];
  const spans = regs.map((m, i) => ({
    method: (m[1] ?? "").toUpperCase(),
    path: m[2] ?? "",
    start: m.index,
    end: regs[i + 1]?.index ?? text.length,
    csrf: false,
  }));
  const routeAt = (i: number) => spans.find((s) => within(i, s));
  const where = (i: number) => {
    const r = routeAt(i);
    return r === undefined ? "outside a route" : `${r.method} ${r.path}`;
  };
  const bad = (i: number, what: string) => {
    if (!exempt) problems.push(`unrecognised guard shape in ${file} (${where(i)}): ${what}`);
  };
  const imports: Span[] = [...text.matchAll(/^import\b[\s\S]*?;/gm)].map((m) => ({
    start: m.index,
    end: m.index + m[0].length,
  }));
  const inImport = (i: number) => imports.some((s) => within(i, s));

  for (const m of text.matchAll(/\b(?:signedInGate|signedInPerson|csrfOk)\s+as\s+\w+/g))
    bad(m.index, `imported under another name: ${m[0]}`);

  // The gates of this file: a const bound to `signedInGate(...)`, or a local arrow function that
  // checks CSRF and never looks at the method.
  const gates = new Map<string, Span>();
  for (const m of text.matchAll(/const\s+(\w+)\s*=\s*signedInGate\(/g))
    gates.set(m[1] ?? "", { start: m.index, end: m.index + m[0].length });
  for (const m of text.matchAll(/const\s+(\w+)\s*=\s*async\s*\([^)]*\)[^=]*=>\s*\{/g)) {
    const end = blockEnd(text, m.index + m[0].length - 1);
    const body = text.slice(m.index, end);
    if (body.includes("csrfOk(") && !/\bmethod\b/.test(body))
      gates.set(m[1] ?? "", { start: m.index, end });
  }
  const inGate = (i: number) => [...gates.values()].some((s) => within(i, s));

  for (const m of text.matchAll(/\bsignedInGate\b/g)) {
    if (inGate(m.index) || inImport(m.index)) continue;
    const r = routeAt(m.index);
    if (r !== undefined && /^signedInGate\([^()]*\)\s*\(/.test(text.slice(m.index))) r.csrf = true;
    else bad(m.index, "signedInGate is neither bound to a const nor called inline in a route");
  }
  for (const m of text.matchAll(/\bcsrfOk\b/g)) {
    if (inGate(m.index) || inImport(m.index)) continue;
    const r = routeAt(m.index);
    if (r !== undefined) r.csrf = true;
    else bad(m.index, "csrfOk is called outside a route and outside a recognised gate");
  }
  for (const m of text.matchAll(/\bsignedInPerson\b/g)) {
    if (inImport(m.index)) continue;
    const r = routeAt(m.index);
    const options = PERSON.exec(text.slice(m.index));
    if (r !== undefined && options !== null) r.csrf ||= options[1] === "true";
    else bad(m.index, "signedInPerson without literal { csrf: true|false } options in a route");
  }
  for (const [name, def] of gates) {
    let used = false;
    for (const m of text.matchAll(new RegExp(`\\b${name}\\b`, "g"))) {
      if (within(m.index, def)) continue;
      const r = routeAt(m.index);
      if (r !== undefined && text.slice(m.index + name.length).startsWith("(")) {
        r.csrf = true;
        used = true;
      } else bad(m.index, `gate ${name} is used other than by a call in a route`);
    }
    if (!used) bad(def.start, `gate ${name} is called by no route`);
  }
  return {
    routes: spans.map(({ method, path, csrf }) => ({ method, path, file, csrf })),
    problems,
  };
}

// Files that define a guard, or check CSRF outside a route. Each is pinned by a test below.
const EXEMPT: Record<string, string> = {
  "auth/session.ts": "defines csrfOk",
  "routes/signed-in.ts": "defines signedInGate",
  "routes/person-session.ts": "defines signedInPerson",
  "auth.ts": "app-wide middleware: CSRF on writes only",
};

function scanApi(): Scan {
  const scans = tsFiles(API_SRC).map((f) => {
    const file = relative(API_SRC, f);
    return scanSource(file, readFileSync(f, "utf8"), file in EXEMPT);
  });
  return { routes: scans.flatMap((s) => s.routes), problems: scans.flatMap((s) => s.problems) };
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

describe("the guard scanner fails closed (self-test on literal sources)", () => {
  const one = (src: string) => scanSource("x.ts", src);
  const unrecognised = /^unrecognised guard shape in x\.ts \(/;

  it("options over several lines are read", () => {
    const s = one(`app.get("/v1/b", async (c) => {
  const state = await signedInPerson(c, deps, {
    csrf: true,
  });
});`);
    expect(s.problems).toEqual([]);
    expect(s.routes).toEqual([{ method: "GET", path: "/v1/b", file: "x.ts", csrf: true }]);
  });

  it("any name of the context argument is read", () => {
    const s = one(`app.get("/v1/c", async (ctx) => {
  const state = await signedInPerson(ctx, deps, { csrf: true });
});`);
    expect(s.problems).toEqual([]);
    expect(s.routes[0]?.csrf).toBe(true);
  });

  it("an inline signedInGate(deps)(c) is a guard", () => {
    const s = one(`app.get("/v1/d", async (c) => {
  const state = await signedInGate(deps)(c);
});`);
    expect(s.problems).toEqual([]);
    expect(s.routes[0]?.csrf).toBe(true);
  });

  it("options in a variable are an unrecognised shape", () => {
    const s = one(`const opts = { csrf: true };
app.get("/v1/e", async (c) => {
  const state = await signedInPerson(c, deps, opts);
});`);
    expect(s.problems).toHaveLength(1);
    expect(s.problems[0]).toMatch(unrecognised);
    expect(s.problems[0]).toContain("GET /v1/e");
  });

  it("a gate reached through a helper is an unrecognised shape", () => {
    const s = one(`const signedIn = signedInGate(deps);
const load = async (c) => signedIn(c);
app.get("/v1/f", async (c) => {
  await load(c);
});`);
    expect(s.problems.length).toBeGreaterThan(0);
    expect(s.problems.every((p) => unrecognised.test(p))).toBe(true);
  });

  it("a local gate is found at any indentation", () => {
    const s = one(`export function register(app) {
      const gate = async (c: Context) => {
        if (!csrfOk(d, c, s)) return no;
        return s;
      };
      app.get("/v1/g", async (c) => {
        await gate(c);
      });
      app.post("/v1/h", async (c) => c.req.method);
}`);
    expect(s.problems).toEqual([]);
    expect(s.routes.map((r) => r.csrf)).toEqual([true, false]);
  });

  it("a read without the CSRF option stays unguarded", () => {
    const s = one(`app.get("/v1/i", async (c) => {
  const state = await signedInPerson(c, deps, { csrf: false });
});`);
    expect(s.problems).toEqual([]);
    expect(s.routes[0]?.csrf).toBe(false);
  });
});

describe("CSRF on reads: web client and API agree (no drift)", () => {
  const { routes, problems } = scanApi();
  const guardedGets = routes.filter((r) => r.method === "GET" && r.csrf);
  const otherGets = routes.filter((r) => r.method === "GET" && !r.csrf);

  it("every guard in the API source has a shape the scan knows", () => {
    expect(problems).toEqual([]);
  });

  it("the exempt files are what they say", () => {
    for (const file of Object.keys(EXEMPT)) expect(tsFiles(API_SRC)).toContain(join(API_SRC, file));
    // The app-wide middleware checks CSRF on writes only, so it guards no read.
    const auth = readFileSync(join(API_SRC, "auth.ts"), "utf8").split("\n");
    const lines = auth.filter((l) => /\bcsrfOk\(/.test(l));
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) expect(l).toMatch(/method !== "GET" && method !== "HEAD" && !csrfOk\(/);
  });

  it("the scan finds the known guarded routes (it has not gone blind)", () => {
    const guarded = (method: string, path: string) =>
      routes.some((r) => r.method === method && r.path === path && r.csrf);
    expect(guarded("GET", "/v1/api-keys")).toBe(true);
    expect(guarded("POST", "/v1/api-keys")).toBe(true);
    expect(guarded("GET", "/v1/report")).toBe(true);
    expect(guarded("GET", "/v1/connectors/accounts")).toBe(true);
    // The client list names tenants: CSRF on the read too (ADR-005 §12 item 8).
    expect(guarded("GET", "/v1/clients")).toBe(true);
    expect(guarded("POST", "/v1/clients")).toBe(true);
    expect(guarded("POST", "/v1/session/client")).toBe(true);
    expect(guarded("POST", "/v1/policy/preview")).toBe(true);
    expect(guarded("DELETE", "/v1/session")).toBe(true);
    // Reads of `signedInPerson(..., { csrf: false })` and `GET /v1/session` are unguarded.
    expect(otherGets.some((r) => r.path === "/v1/session")).toBe(true);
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
