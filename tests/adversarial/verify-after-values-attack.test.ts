// ADR-033 §2.3 and §2.4: the small values a wrapped call is built from, TypeScript against Python
// (C10, independent tester; follows C11's first pass on verify-after-text-attack.test.ts, which
// compared only the idempotency key). The `since` string, one second earlier, the framework's call
// id and its trace id must come out the same in both languages for the same input, hostile ones
// included. Skipped without `python3`, except in CI, where the sibling file already fails a case of
// its own for a missing `python3`.
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  callIdFor,
  earlierByOneSecond,
  sinceString,
  traceIdFor,
} from "../../packages/sdk-ts/src/verify-after/text.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const pySrc = resolve(root, "sdks/python/src");
const hasPython = spawnSync("python3", ["--version"], { encoding: "utf8" }).status === 0;

describe("the small values a call is built from, TypeScript against Python (ADR-033 §2.3)", () => {
  it.runIf(hasPython)(
    "the Python core agrees on since, one second earlier, the call id and the trace id, hostile inputs included",
    () => {
      const times: [number, number][] = [
        [Date.UTC(2026, 11, 23, 9, 0, 0, 5), 0],
        [Date.UTC(2026, 11, 23, 9, 0, 0, 5), 2000],
        [Date.UTC(2026, 11, 23, 9, 0, 0, 5) + 0.9, 0.2],
        [Date.UTC(2027, 0, 1, 0, 0, 0, 0), 1],
        [Date.UTC(1970, 0, 1, 0, 0, 0, 1), 0],
        [Date.UTC(2026, 11, 23, 9, 0, 0, 0) - 0.5, 0],
        [Date.UTC(2026, 11, 23, 9, 0, 0, 999) + 0.999, 0],
      ];
      const sinces = [
        "2026-12-23T09:00:00.000Z",
        "2026-12-23T00:00:00.123Z",
        "2027-01-01T00:00:00.999Z",
        "2026-12-23T09:00:00Z",
        "2026-12-23T09:00:00.000+00:00",
        "2026-12-23 09:00:00.000Z",
        "not a time",
        "",
      ];
      // Not compared: a fraction that is not exactly three digits. Python's strptime takes one to six,
      // TypeScript refuses; `since` always comes from sinceString (three digits), so no live path
      // reaches the difference, and the refusing side is the safe one (see the case below).
      const looseFractions = [
        "2026-12-23T09:00:00.5Z",
        "2026-12-23T09:00:00.50Z",
        "2026-12-23T09:00:00.0005Z",
      ];
      for (const x of looseFractions) expect(() => earlierByOneSecond(x), x).toThrow();
      const ids: unknown[] = [
        "call_1",
        "a b",
        "x".repeat(255),
        "x".repeat(256),
        "",
        "a\nb",
        "abc\n",
        "caf\u00e9",
        "a\u007fb",
        1,
        null,
        {},
      ];
      const traces: unknown[] = [
        "0af7651916cd43dd8448eb211c80319c",
        "0AF7651916CD43DD8448EB211C80319C",
        "0".repeat(32),
        "0af7651916cd43dd8448eb211c80319c\n",
        "0af7651916cd43dd8448eb211c80319",
        null,
        1,
        {},
      ];
      const r = spawnSync(
        "python3",
        [
          "-I",
          "-c",
          `import json, sys
sys.path.insert(0, sys.argv[1])
from levyrail.verify_after import _text as t
d = json.load(sys.stdin)
def tryit(f):
    try:
        return f()
    except Exception as e:
        return "raised"
def kept(x):
    r = t.call_id_for(x)
    return r == x
json.dump({
  "since": [tryit(lambda p=p: t.since_string(p[0], p[1])) for p in d["times"]],
  "earlier": [tryit(lambda s=s: t.earlier_by_one_second(s)) for s in d["sinces"]],
  "call": [kept(x) for x in d["ids"]],
  "trace": [t.trace_id_for(x) for x in d["traces"]],
}, sys.stdout)`,
          pySrc,
        ],
        { input: JSON.stringify({ times, sinces, ids, traces }), encoding: "utf8" },
      );
      expect(r.status, r.stderr).toBe(0);
      const py = JSON.parse(r.stdout) as {
        since: string[];
        earlier: string[];
        call: boolean[];
        trace: (string | null)[];
      };
      const attempt = (f: () => string): string => {
        try {
          return f();
        } catch {
          return "raised";
        }
      };
      expect(times.map(([n, m]) => attempt(() => sinceString(n, m)))).toEqual(py.since);
      expect(sinces.map((x) => attempt(() => earlierByOneSecond(x)))).toEqual(py.earlier);
      expect(ids.map((x) => callIdFor(x) === x)).toEqual(py.call);
      expect(traces.map((x) => traceIdFor(x))).toEqual(py.trace);
    },
  );
});
