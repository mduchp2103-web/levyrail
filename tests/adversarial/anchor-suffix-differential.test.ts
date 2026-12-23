// ADR-035 §5, the ERC-8021 suffix rule that two SDKs implement separately (C10, independent
// tester). The shared vectors (tests/contract/vectors/anchor-suffix.json) say what each SDK must
// answer on forty-odd hand-built tails; this file attacks the gaps between them: thousands of
// mutated and random tails go through the TypeScript reader and the Python reader, and the two must
// never disagree. A tail one SDK takes and the other refuses is a receipt that verifies in one
// language and fails in the other (and a missed refusal is an anchor that is not exactly the record).
//
// The Python side runs through `python3` on the module file alone (standard library only, as the
// module says); the comparison is skipped where there is no `python3`, except in CI (`CI` set), where a missing
// `python3` is a failure of its own, so the comparison cannot go quiet.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { anchorDataHolds, isErc8021Suffix } from "../../packages/sdk-ts/src/anchor/erc8021.js";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");
const pyModule = resolve(root, "sdks/python/src/levyrail/_erc8021.py");
const vectors = JSON.parse(
  readFileSync(resolve(root, "tests/contract/vectors/anchor-suffix.json"), "utf8"),
) as { cases: { name: string; tail: string; result: string }[] };

const MARKER = "80218021802180218021802180218021";
const RECORD = `0x${"4c524131".padEnd(88, "ab")}`; // 44 bytes: only its length and prefix matter here

const python = spawnSync("python3", ["--version"], { encoding: "utf8" });
const hasPython = python.status === 0;

/** What the Python reader answers for each tail and each full data string. */
function pythonAnswers(tails: string[], datas: string[]): { tails: boolean[]; datas: boolean[] } {
  const script = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("erc", sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
req = json.load(sys.stdin)
out = {"tails": [], "datas": []}
for t in req["tails"]:
    try: out["tails"].append(bool(m.is_erc8021_suffix(t)))
    except BaseException as e: out["tails"].append("raised:" + type(e).__name__)
for d in req["datas"]:
    try: out["datas"].append(bool(m.anchor_data_holds(d, req["record"])))
    except BaseException as e: out["datas"].append("raised:" + type(e).__name__)
json.dump(out, sys.stdout)
`;
  const r = spawnSync("python3", ["-I", "-c", script, pyModule], {
    input: JSON.stringify({ tails, datas, record: RECORD }),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: 120_000,
  });
  if (r.status !== 0) throw new Error(`python3 failed: ${r.stderr.slice(0, 500)}`);
  return JSON.parse(r.stdout) as { tails: boolean[]; datas: boolean[] };
}

/** A small deterministic generator, so a failing case can be rerun. */
function prng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}
const hex = (n: number) => n.toString(16).padStart(2, "0");

/** The hand-built accepted tails of the shared vectors: the seeds of every mutation. */
const seeds = vectors.cases.map((c) => c.tail).filter((t) => t.length > 0);

function mutations(): string[] {
  const rnd = prng(0x1851);
  const pick = <T>(a: readonly T[]): T => a[Math.floor(rnd() * a.length)] as T;
  const out = new Set<string>(vectors.cases.map((c) => c.tail));
  const bytes = (t: string) => t.match(/../g) ?? [];
  for (const seed of seeds) {
    const b = bytes(seed);
    // every byte replaced by a few other values, and by its neighbours' values
    for (let i = 0; i < b.length; i++) {
      for (const v of [
        0x00,
        0xff,
        0x80,
        0x1f,
        0x20,
        0x7f,
        0xa0,
        0xbf,
        0xff - parseInt(b[i] ?? "0", 16),
      ])
        out.add([...b.slice(0, i), hex(v), ...b.slice(i + 1)].join(""));
      out.add([...b.slice(0, i), ...b.slice(i + 1)].join("")); // a byte deleted
      out.add([...b.slice(0, i), "00", ...b.slice(i)].join("")); // a byte inserted
    }
    // truncated everywhere, and with the marker put back
    for (let i = 0; i < b.length; i++) {
      out.add(b.slice(0, i).join(""));
      out.add(b.slice(0, i).join("") + MARKER);
    }
    // case, prefix and spacing spellings of an otherwise good tail
    out.add(seed.toUpperCase());
    out.add(`0x${seed}`);
    out.add(` ${seed}`);
    out.add(`${seed} `);
    out.add(`${seed}\n`);
    out.add(seed.slice(1));
    out.add(`${seed}0`);
    out.add(seed + seed);
  }
  // random CBOR-ish bodies in front of a correct length, schema byte and marker
  const heads = [
    0xa0, 0xa1, 0xa2, 0xa3, 0xb8, 0xbf, 0x80, 0x9f, 0xc0, 0xd8, 0x60, 0x61, 0x7f, 0xf6, 0x40,
  ];
  for (let n = 0; n < 4000; n++) {
    const len = Math.floor(rnd() * 40);
    const body = Array.from({ length: len }, (_, i) =>
      i === 0
        ? pick(heads)
        : rnd() < 0.5
          ? pick([0x61, 0x62, 0x63, 0x00, 0x01, 0x6b, 0xa1, 0x81])
          : Math.floor(rnd() * 256),
    );
    const lenField = rnd() < 0.85 ? len : len + (rnd() < 0.5 ? 1 : -1);
    const schema = rnd() < 0.9 ? 2 : pick([0, 1, 3, 255]);
    out.add(
      body.map(hex).join("") +
        hex((lenField >> 8) & 0xff) +
        hex(lenField & 0xff) +
        hex(schema) +
        MARKER,
    );
  }
  // deep nesting around the depth limit of both readers
  for (const depth of [14, 15, 16, 17, 18, 40, 200]) {
    for (const opener of ["81", "a161", "c0", "9f"]) {
      const map = `a16178${opener.repeat(depth)}00`;
      const len = map.length / 2;
      out.add(`${map}${hex(len >> 8)}${hex(len & 0xff)}02${MARKER}`);
    }
  }
  return [...out];
}

const suite = hasPython ? describe : describe.skip;

describe("the Python side of the comparison", () => {
  it("is present wherever CI runs (a skipped comparison is not a pass)", () => {
    if (process.env["CI"] !== undefined && process.env["CI"] !== "") expect(hasPython).toBe(true);
  });
});

suite("the ERC-8021 suffix rule: TypeScript and Python never disagree (ADR-035 §5)", () => {
  const tails = mutations();
  const datas = tails.flatMap((t) => [`${RECORD}${t}`, `${RECORD}${t}`.toUpperCase()]);
  const ts = {
    tails: tails.map((t) => isErc8021Suffix(t)),
    datas: datas.map((d) => anchorDataHolds(d, RECORD)),
  };
  const py = hasPython ? pythonAnswers(tails, datas) : { tails: [], datas: [] };

  it("runs a few thousand distinct tails", () => {
    expect(tails.length).toBeGreaterThan(3000);
    expect(ts.tails.some(Boolean)).toBe(true);
    expect(ts.tails.some((x) => !x)).toBe(true);
  });

  it("takes and refuses the same tails (is_erc8021_suffix)", () => {
    const diff = tails
      .map((t, i) => ({ t, ts: ts.tails[i], py: py.tails[i] }))
      .filter((x) => x.ts !== x.py);
    expect(diff.slice(0, 5), `${String(diff.length)} disagreements`).toEqual([]);
  });

  it("takes and refuses the same data strings (anchor_data_holds), upper case included", () => {
    const diff = datas
      .map((d, i) => ({ d: d.slice(RECORD.length), ts: ts.datas[i], py: py.datas[i] }))
      .filter((x) => x.ts !== x.py);
    expect(diff.slice(0, 5), `${String(diff.length)} disagreements`).toEqual([]);
  });

  it("neither reader raises on any input", () => {
    expect(py.tails.filter((x) => typeof x === "string")).toEqual([]);
    expect(py.datas.filter((x) => typeof x === "string")).toEqual([]);
  });

  it("an accepted tail is lower-case hex and ends with the marker", () => {
    for (const [i, t] of tails.entries()) {
      if (ts.tails[i] !== true) continue;
      expect(/^([0-9a-f]{2})*$/.test(t), t).toBe(true);
      expect(t.endsWith(MARKER), t).toBe(true);
    }
  });

  it("the data is the record alone or the record and one suffix: never another record, never upper case", () => {
    for (const [i, d] of datas.entries()) {
      if (ts.datas[i] !== true) continue;
      expect(d.startsWith(RECORD), d).toBe(true);
      expect(d.slice(RECORD.length) === "" || isErc8021Suffix(d.slice(RECORD.length))).toBe(true);
    }
    expect(anchorDataHolds(RECORD.toUpperCase(), RECORD)).toBe(false);
    expect(anchorDataHolds(RECORD.slice(0, -2), RECORD)).toBe(false);
    expect(anchorDataHolds(`${RECORD}${RECORD.slice(2)}`, RECORD)).toBe(false);
  });
});
