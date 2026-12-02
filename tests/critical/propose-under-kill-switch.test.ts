// C4 guard for issue #576 (review of #574; ADR-008 §2.5, api-spec §4.6): `proposeAction` refuses a
// new proposal under a kill switch only when its caller passes `refuseUnderKillSwitch: true` (off by
// default, so that two merged tests can make actions under a switch on purpose). For a managed
// action the attempt insert and `claim_jobs` still stop it (spec §5.1); for a delegated one there is
// no attempt insert, so a route that forgets the flag would let work start under a switch. This
// case reads the product code (not the tests) and requires the flag at every call.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..", "..");
const SKIP = new Set(["node_modules", "dist", "test", "tests", "coverage", ".turbo"]);

/** Every .ts/.tsx file under the product source trees of apps/* and packages/*. */
function sources(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (SKIP.has(name)) continue;
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.tsx?$/.test(name) && !/\.(test|spec)\.tsx?$/.test(name)) out.push(p);
    }
  };
  for (const top of ["apps", "packages"]) {
    const base = join(ROOT, top);
    for (const pkg of readdirSync(base)) {
      const src = join(base, pkg, "src");
      try {
        if (statSync(src).isDirectory()) walk(src);
      } catch {
        // a package without src/
      }
    }
  }
  return out;
}

/** The argument list of each call `name(` in `text`, by matching parentheses. */
function callsOf(text: string, name: string): string[] {
  const out: string[] = [];
  const re = new RegExp(`(?<![\\w.])${name}\\s*\\(`, "g");
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    // The definition is not a call.
    if (/function\s+$/.test(text.slice(Math.max(0, m.index - 20), m.index))) continue;
    let depth = 0;
    let i = m.index + m[0].length - 1;
    for (; i < text.length; i++) {
      if (text[i] === "(") depth++;
      else if (text[i] === ")" && --depth === 0) break;
    }
    out.push(text.slice(m.index, i + 1));
  }
  return out;
}

/** The calls of a proposal: the composed one and the two steps of the split route (#323). */
const PROPOSE_CALLS = ["proposeAction", "prepareProposal", "commitProposal"];
/**
 * Where the three are defined: `proposeAction` there composes the two steps and forwards its
 * caller's input unchanged, and that caller is checked like any other.
 */
const DEFINED_IN = "packages/db/src/actions/propose.ts";

/** `args` and, for each `...name` spread in it, the object literal `const name = { … }` of `text`. */
function withSpreads(text: string, args: string): string {
  let out = args;
  for (const m of args.matchAll(/\.\.\.([A-Za-z_$][\w$]*)/g)) {
    const at = text.search(new RegExp(`const\\s+${m[1] ?? ""}\\s*=\\s*\\{`));
    if (at < 0) continue;
    let depth = 0;
    let i = text.indexOf("{", at);
    const from = i;
    for (; i < text.length; i++) {
      if (text[i] === "{") depth++;
      else if (text[i] === "}" && --depth === 0) break;
    }
    out += text.slice(from, i + 1);
  }
  return out;
}

describe("every product call of proposeAction refuses under a kill switch (#576)", () => {
  const calls = sources().flatMap((file) => {
    if (relative(ROOT, file) === DEFINED_IN) return [];
    const text = readFileSync(file, "utf8");
    return PROPOSE_CALLS.flatMap((name) =>
      callsOf(text, name).map((args) => ({
        at: relative(ROOT, file),
        args,
        withInput: withSpreads(text, args),
      })),
    );
  });

  it("finds the calls (the scan is not empty: the managed propose route calls it)", () => {
    expect(calls.map((c) => c.at)).toContain("apps/api/src/routes/actions.ts");
  });

  it("passes refuseUnderKillSwitch: true at each of them", () => {
    const missing = calls
      .filter((c) => !/refuseUnderKillSwitch\s*:\s*true\b/.test(c.args))
      .map((c) => c.at);
    expect(missing).toEqual([]);
  });

  // The daily action quota (ADR-005 §2.10, #289) is optional in `proposeAction` for the same
  // reason: omitted means no quota. Every product call passes it (review of #289, N1).
  it("passes the org's dailyActionLimit at each of them", () => {
    const missing = calls
      .filter((c) => !/[{,]\s*dailyActionLimit\s*[:,}]/.test(c.withInput))
      .map((c) => c.at);
    expect(missing).toEqual([]);
  });

  it("the scan sees a call that forgets the flag (self-check of the matcher)", () => {
    const text = `const a = await proposeAction(db, p, { idempotencyKey: "k", expiresAt: x }, now);
      export async function proposeAction(db: Db) {}
      const b = await proposeAction(db, p, { refuseUnderKillSwitch: true, f: g(h) }, now);`;
    const found = callsOf(text, "proposeAction");
    expect(found).toHaveLength(2);
    expect(found.map((c) => /refuseUnderKillSwitch\s*:\s*true\b/.test(c))).toEqual([false, true]);
  });
  it("the quota is matched as a key of the input, not as a value given to another key (self-check)", () => {
    const key = /[{,]\s*dailyActionLimit\s*[:,}]/;
    expect(
      ["{ dailyActionLimit, x }", "{ a, dailyActionLimit: n }", "{ other: dailyActionLimit }"].map(
        (t) => key.test(t),
      ),
    ).toEqual([true, true, false]);
  });
  it("reads the object spread into a call, and only a key of it (self-check of withSpreads)", () => {
    const text = `const input = { a: 1, dailyActionLimit, b: { c: 2 } };
      const other = { x: dailyActionLimit };
      f(tx, { ...input, refuseUnderKillSwitch: true });
      g(tx, { ...other, refuseUnderKillSwitch: true });`;
    const key = /[{,]\s*dailyActionLimit\s*[:,}]/;
    const [f, g] = [callsOf(text, "f")[0] ?? "", callsOf(text, "g")[0] ?? ""];
    expect([key.test(withSpreads(text, f)), key.test(withSpreads(text, g))]).toEqual([true, false]);
  });
});
