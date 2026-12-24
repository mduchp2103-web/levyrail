// ADR-035 §6.2 and ADR-023 §4.3: what the page reads of an anchor is what the contract allows, and
// nothing a failure can turn into a success (C10, independent tester). The page reads the public
// roots and a receipt's `anchors[]` with hand-written readers (apps/web does not import the
// contract's parsers), and a fixed list of cases holds the two equal on the cases someone thought
// of. Here thousands of mutated days, chains and receipts go through both, and they must agree:
// a day the page shows that the contract refuses is a state the server cannot send (a "stamped"
// day with no token, an "anchored" chain with no transaction); a day the page refuses that the
// contract allows is a real answer shown as "could not be read".
import { describe, expect, it } from "vitest";
import {
  AnchorChainEntry,
  PublicAnchorPeriod,
} from "../../../packages/contracts/src/api/receipt-anchor.js";
import { anchorLines } from "../src/anchor-lines.js";
import { readChain } from "../src/anchor-lines.js";
import { readDay, timestampWords } from "../src/public-anchors.js";

const TX = `0x${"a".repeat(64)}`;
const SIG = "1".repeat(64);
const chainOf = (over: Record<string, unknown> = {}) => ({
  chain: "eip155:8453",
  status: "anchored",
  tx: TX,
  block: "123",
  block_time: "2026-12-23T00:10:00.000Z",
  ...over,
});
const stampedAt = {
  status: "stamped",
  gen_time: "2026-12-23T00:16:31.000Z",
  tsa: "CN=Example TSA",
  token_sha256: "d".repeat(64),
};
const dayOf = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  period: "2026-12-23",
  tree_size: 64,
  root: "b".repeat(64),
  chains: [chainOf()],
  timestamp: stampedAt,
  ...over,
});
const none = { gen_time: null, tsa: null, token_sha256: null };
const DAYS = [
  dayOf(),
  dayOf({ timestamp: { status: "pending", ...none } }),
  dayOf({ timestamp: { status: "failed", ...none } }),
  (() => {
    const d = dayOf();
    delete d["timestamp"];
    return d;
  })(),
  dayOf({ chains: [chainOf({ chain: "eip155:84532", status: "pending", tx: null, block: null, block_time: null })] }), // prettier-ignore
  dayOf({ chains: [chainOf({ chain: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", tx: SIG, block: "9" })] }), // prettier-ignore
  dayOf({ chains: [chainOf({ status: "unknown", tx: null, block: null, block_time: null })] }),
];
const POOL: unknown[] = [
  null, "", " ", "0", 0, -1, 1.5, 2 ** 53, true, false, [], {}, "x".repeat(300), "A".repeat(64),
  "a".repeat(63), "a".repeat(65), "2026-02-30", "2026-12-23T00:00:00Z", "2026-12-23T00:00:00.0000Z",
  "2026-12-23t00:00:00.000z", "Z", `0x${"A".repeat(64)}`, "eip155:8453", "eip155:84532",
  "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", "\u00e9",
  "a\nb", "__proto__", 15, 16, 32, 48, 64, 1048576, 2097152, "007", "pending", "failed",
  "stamped", "anchored", "unknown", "2026-12-23", "2026-13-01", "9".repeat(21),
]; // prettier-ignore

/** A fixed-seed generator, so a red run is the same run on every machine. */
const generator = (seed: number) => {
  let s = seed;
  return (n: number): number => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s % n;
  };
};
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;
type Path = (string | number)[];
function pathsOf(x: unknown, at: Path = []): Path[] {
  const out: Path[] = [at];
  if (Array.isArray(x)) x.forEach((v, i) => out.push(...pathsOf(v, [...at, i])));
  else if (x !== null && typeof x === "object")
    for (const k of Object.keys(x)) out.push(...pathsOf((x as Record<string, unknown>)[k], [...at, k])); // prettier-ignore
  return out;
}
/** One to three changes to a copy: a value replaced, a key or an array member removed, a key added. */
function mutate(from: unknown, rnd: (n: number) => number, noAdd = false): unknown {
  const x = clone(from);
  const times = 1 + rnd(3);
  for (let m = 0; m < times; m += 1) {
    const targets = pathsOf(x).filter((p) => p.length > 0);
    const at = targets[rnd(targets.length)];
    if (at === undefined) break;
    let parent = x as Record<string | number, unknown>;
    for (const k of at.slice(0, -1)) parent = parent[k] as Record<string | number, unknown>;
    const last = at[at.length - 1] as string | number;
    const mode = rnd(4);
    if (mode === 0) {
      if (Array.isArray(parent)) parent.splice(last as number, 1);
      else delete parent[last]; // eslint-disable-line @typescript-eslint/no-dynamic-delete
    } else if (mode === 1 && !Array.isArray(parent)) {
      // an unknown key on a chain entry is a known difference
      if (!noAdd && !at.slice(0, -1).includes("chains"))
        parent[`extra${String(rnd(3))}`] = POOL[rnd(POOL.length)];
    } else parent[last] = POOL[rnd(POOL.length)];
  }
  return x;
}
const N = 5000;

describe("the page reads what the contract allows, and no more", () => {
  it("a day of the public roots: the page and PublicAnchorPeriod accept the same days", () => {
    const rnd = generator(20261224);
    let both = 0;
    let neither = 0;
    const apart: string[] = [];
    for (let i = 0; i < N; i += 1) {
      const x = mutate(DAYS[rnd(DAYS.length)], rnd);
      const page = readDay(x) !== null;
      const contract = PublicAnchorPeriod.safeParse(x).success;
      if (page === contract) {
        if (page) both += 1;
        else neither += 1;
      } else apart.push(`${page ? "page only" : "contract only"}: ${JSON.stringify(x)}`);
    }
    expect(apart.slice(0, 3)).toEqual([]);
    // the run is not empty on either side: it tests accepted days and refused ones
    expect(both).toBeGreaterThan(50);
    expect(neither).toBeGreaterThan(50);
  });

  it("one chain of a day or a receipt: readChain and AnchorChainEntry accept the same entries", () => {
    const rnd = generator(1224);
    const seeds = [
      chainOf(),
      chainOf({ chain: "eip155:84532", status: "pending", tx: null, block: null, block_time: null }), // prettier-ignore
      chainOf({ chain: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", tx: SIG }),
      chainOf({ status: "unknown", tx: null, block: null, block_time: null }),
    ];
    let both = 0;
    const apart: string[] = [];
    for (let i = 0; i < N; i += 1) {
      const x = mutate(seeds[rnd(seeds.length)], rnd, true);
      const page = readChain(x) !== null;
      const contract = AnchorChainEntry.safeParse(x).success;
      if (page && contract) both += 1;
      if (page !== contract) apart.push(`${page ? "page only" : "contract only"}: ${JSON.stringify(x)}`); // prettier-ignore
    }
    expect(apart.slice(0, 3)).toEqual([]);
    expect(both).toBeGreaterThan(50);
  });

  it("a receipt's anchors[]: a chain line is shown only for chains the contract accepts, and 'Anchored' only for an anchored one", () => {
    const rnd = generator(7);
    const entry = (over: Record<string, unknown> = {}) => ({
      schema: "levyrail.receipt_anchor.v1",
      receipt_version: 1,
      kid: "k1",
      period: "2026-12-23",
      tree_size: 16,
      leaf_index: 3,
      salt: "c".repeat(64),
      path: ["d".repeat(64), "d".repeat(64), "d".repeat(64), "d".repeat(64)],
      root: "b".repeat(64),
      chains: [chainOf()],
      ...over,
    });
    let shown = 0;
    for (let i = 0; i < N; i += 1) {
      const anchors = mutate([entry(), entry({ chains: [chainOf({ status: "pending", tx: null, block: null, block_time: null })] })], rnd); // prettier-ignore
      const lines = anchorLines(anchors);
      if (lines.kind !== "lines") continue;
      shown += 1;
      const chains = (anchors as { chains: unknown[] }[]).flatMap((a) => a.chains);
      for (const c of chains) expect(AnchorChainEntry.safeParse(c).success, JSON.stringify(c)).toBe(true); // prettier-ignore
      const anchored = new Set(
        chains
          .filter((c) => (c as { status: string }).status === "anchored")
          .map((c) => (c as { chain: string }).chain),
      );
      for (const text of lines.lines) {
        if (!text.startsWith("Anchored on ")) continue;
        expect(
          [...anchored].some((id) => text.includes(id === "eip155:8453" ? "Base on" : "on ")),
        ).toBe(true);
      }
    }
    expect(shown).toBeGreaterThan(50);
  });

  it("a day's timestamp is worded as dated only when it is stamped, with an authority, a time and a token", () => {
    const rnd = generator(99);
    const at = (iso: string) => iso;
    let dated = 0;
    for (let i = 0; i < N; i += 1) {
      const x = mutate(DAYS[rnd(DAYS.length)], rnd);
      const day = readDay(x);
      if (day === null) continue;
      const words = timestampWords(day.timestamp, at);
      const t = (x as { timestamp?: Record<string, unknown> }).timestamp;
      const stamped =
        t !== undefined &&
        t["status"] === "stamped" &&
        typeof t["token_sha256"] === "string" &&
        typeof t["tsa"] === "string" &&
        typeof t["gen_time"] === "string";
      expect(words.startsWith("Dated by "), words).toBe(stamped);
      if (stamped) dated += 1;
    }
    expect(dated).toBeGreaterThan(20);
  });

  it("an unknown key on a chain entry is refused by the page as the contract refuses it", () => {
    for (const x of [
      chainOf({ extra: 1 }),
      chainOf({ status: "pending", tx: null, block: null, block_time: null, note: "x" }),
    ]) {
      // prettier-ignore
      expect(AnchorChainEntry.safeParse(x).success).toBe(false);
      expect(readChain(x)).toBeNull();
      expect(readDay(dayOf({ chains: [x] }))).toBeNull();
    }
  });
});
