// RFC 8785 canonical bytes are what Levyrail signs and what every SDK checks (ADR-018 §2, §6), so
// the TypeScript canonicalizer and the Python one must make the same bytes for every value both
// accept, and refuse the same values (C10, independent tester). A difference is a receipt that
// verifies in one language and not in the other. Thousands of generated values go through both:
// member names that sort differently by UTF-16 unit and by code point, numbers around every
// notation boundary of ECMAScript, strings with every kind of escape, and nesting at the limit.
//
// The Python side runs through `python3` on the module file alone (standard library only); the
// file is skipped where there is no `python3`.
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { canonicalBytes } from "../../packages/sdk-ts/src/receipt/canonicalize.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const pyModule = resolve(root, "sdks/python/src/levyrail/_canonical.py");
const hasPython = spawnSync("python3", ["--version"], { encoding: "utf8" }).status === 0;

type Answer = { ok: true; hex: string } | { ok: false };

/** The Python canonicalizer on each JSON text: the bytes in hex, or a refusal. */
function pythonAnswers(texts: string[]): Answer[] {
  const script = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("canon", sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
out = []
for t in json.load(sys.stdin):
    try:
        out.append({"ok": True, "hex": m.canonical_bytes(json.loads(t)).hex()})
    except BaseException:
        out.append({"ok": False})
json.dump(out, sys.stdout)
`;
  const r = spawnSync("python3", ["-I", "-c", script, pyModule], {
    input: JSON.stringify(texts),
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    timeout: 120_000,
  });
  if (r.status !== 0) throw new Error(`python3 failed: ${r.stderr.slice(0, 500)}`);
  return JSON.parse(r.stdout) as Answer[];
}

function tsAnswer(text: string): Answer {
  try {
    const bytes = canonicalBytes(JSON.parse(text));
    return { ok: true, hex: Buffer.from(bytes).toString("hex") };
  } catch {
    return { ok: false };
  }
}

function prng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

// Member names and string values that stress sorting and escaping. Written as JSON escapes so the
// file holds no invisible character.
const WORDS = [
  '""',
  '"a"',
  '"b"',
  '"B"',
  '"10"',
  '"2"',
  '"\\u00e9"',
  '"e\\u0301"',
  '"\\uff5e"',
  '"\\ue000"',
  '"\\ud83d\\ude00"',
  '"\\ud800\\udc00"',
  '"\\udbff\\udfff"',
  '"\\u0000"',
  '"\\u001f"',
  '"\\u007f"',
  '"\\u0080"',
  '"\\u2028"',
  '"\\u2029"',
  '"\\ufeff"',
  '"\\u200b"',
  '"\\""',
  '"\\\\"',
  '"\\/"',
  '"\\b\\f\\n\\r\\t"',
  '"\\ud800"',
  '"\\udc00"',
  '"\\udc00\\ud800"',
  '"a\\ud800"',
];
const NUMBERS = [
  "0",
  "-0",
  "0.0",
  "-0.0",
  "1",
  "-1",
  "1.0",
  "1.5",
  "0.1",
  "0.2",
  "0.30000000000000004",
  "100",
  "1e2",
  "1E2",
  "1e21",
  "1e22",
  "1e-6",
  "1e-7",
  "1.5e-7",
  "123456789012345680000",
  "1234567890123456789012",
  "9007199254740991",
  "9007199254740992",
  "9007199254740993",
  "-9007199254740993",
  "5e-324",
  "2.2250738585072014e-308",
  "1.7976931348623157e308",
  "1e309",
  "-1e309",
  "4.35",
  "0.000001",
  "0.0000001",
  "12345678.9",
  "1e100",
  "1.5e300",
  "333333333333333300000",
  "9.999999999999999e22",
  "1e-100",
  "123e-20",
  "100000000000000000000",
  "1000000000000000000000",
];

function value(rnd: () => number, depth: number): string {
  const pick = <T>(a: readonly T[]): T => a[Math.floor(rnd() * a.length)] as T;
  const r = rnd();
  if (depth <= 0 || r < 0.45) {
    const k = rnd();
    if (k < 0.4) return pick(NUMBERS);
    if (k < 0.8) return pick(WORDS);
    return pick(["true", "false", "null"]);
  }
  if (r < 0.7) {
    const n = Math.floor(rnd() * 4);
    return `[${Array.from({ length: n }, () => value(rnd, depth - 1)).join(",")}]`;
  }
  const n = Math.floor(rnd() * 6);
  // duplicate names are legal text for both parsers (the last wins in both)
  return `{${Array.from({ length: n }, () => `${pick(WORDS)}:${value(rnd, depth - 1)}`).join(",")}}`;
}

function nested(open: string, close: string, depth: number): string {
  return `${open.repeat(depth)}1${close.repeat(depth)}`;
}

function cases(): string[] {
  const rnd = prng(0x8785);
  const out = new Set<string>();
  for (const w of WORDS) out.add(w);
  for (const x of NUMBERS) out.add(x);
  // every pair of names in one object: the sort order of all of them against each other
  for (const a of WORDS) for (const b of WORDS) out.add(`{${a}:1,${b}:2}`);
  for (let i = 0; i < 6000; i++) out.add(value(rnd, 4));
  // nesting at the depth limit of both (64)
  for (const d of [62, 63, 64, 65, 66]) {
    out.add(nested("[", "]", d));
    out.add(nested('{"a":', "}", d));
  }
  return [...out];
}

const suite = hasPython ? describe : describe.skip;

suite("RFC 8785: the TypeScript and Python canonicalizers make the same bytes (ADR-018 §6)", () => {
  const texts = cases();
  // Texts that JSON.parse refuses are not cases (both parsers differ on lone-surrogate escapes).
  const usable = texts.filter((t) => {
    try {
      JSON.parse(t);
      return true;
    } catch {
      return false;
    }
  });
  const ts = usable.map(tsAnswer);
  const py = pythonAnswers(usable);

  it("runs a few thousand distinct values, some canonicalized and some refused", () => {
    expect(usable.length).toBeGreaterThan(3000);
    expect(ts.some((a) => a.ok)).toBe(true);
    expect(ts.some((a) => !a.ok)).toBe(true);
  });

  it("gives the same bytes, or the same refusal, for every value", () => {
    const diff = usable
      .map((t, i) => ({ t, ts: ts[i], py: py[i] }))
      .filter((x) => JSON.stringify(x.ts) !== JSON.stringify(x.py));
    expect(diff.slice(0, 5), `${String(diff.length)} disagreements`).toEqual([]);
  });

  it("sorts member names by UTF-16 unit: an astral name comes before U+E000 and U+FF5E", () => {
    const text = '{"\\uff5e":1,"\\ud83d\\ude00":2,"\\ue000":3}';
    const want = Buffer.from('{"\u{1F600}":2,"\uE000":3,"\uFF5E":1}').toString("hex");
    expect(tsAnswer(text)).toEqual({ ok: true, hex: want });
    expect(pythonAnswers([text])[0]).toEqual({ ok: true, hex: want });
  });

  it("refuses a lone surrogate in a name or a value, in both", () => {
    for (const t of ['"\\ud800"', '{"\\udc00":1}', '["a\\ud800"]']) {
      expect(tsAnswer(t), t).toEqual({ ok: false });
      expect(pythonAnswers([t])[0], t).toEqual({ ok: false });
    }
  });
});
