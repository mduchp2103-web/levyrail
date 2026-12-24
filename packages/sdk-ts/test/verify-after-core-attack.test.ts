// ADR-033 §2.2, rule 2 (C10, independent tester; verify-after-core.test.ts holds the acceptance cases
// and the ported Python cases, with fake ports). Here the key is followed on the wire: the built-in
// client is used, `fetch` is a recorder, and what each request carries is read. What is tried: a key
// never travels for another run (two runs of one core, run in turn and at once, each carry their own);
// a per-run key that is refused makes no request at all, with the configured key either; an
// inherited `apiKey` (a polluted prototype) or a getter that changes its answer never picks a key; an
// options object that is a Proxy, frozen, or full of odd keys never weakens the gate or throws a
// different error; the printed forms of the core, a run and its port never hold a key; and the error
// of a bad option never repeats the key or the base URL it was given.
import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createVerifyAfter, type MappedTool } from "../src/index.js";

const KEY_A = "lr_live_aaaa1111_" + "A".repeat(40);
const KEY_B = "lr_live_bbbb2222_" + "B".repeat(40);
const KEY_C = "lr_live_cccc3333_" + "C".repeat(40);
const BASE = "https://api.example.com";
const tool: MappedTool = { type: "notion.create_page", expected: () => ({ title: "x" }) };

interface Sent {
  readonly auth: string | null;
  readonly url: string;
}
let sent: Sent[] = [];
beforeEach(() => {
  sent = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      sent.push({
        auth: headers.get("authorization"),
        url: typeof url === "string" ? url : url instanceof URL ? url.href : url.url,
      });
      return Promise.resolve(
        new Response(
          JSON.stringify({ verification_id: "v1", state: "done", verdict: "VERIFIED" }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        ),
      );
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
});

/** One mapped call through a run: `before`, then `after` with an empty result. */
const oneCall = async (r: ReturnType<ReturnType<typeof createVerifyAfter>["run"]>) => {
  const c = r.before("t", {});
  if (c === null || "kind" in c) throw new Error("mapped");
  await r.after(c, {});
};

describe("a key travels only for its own run (rule 2), on the wire", () => {
  it("the configured key and two per-run keys: each run's requests carry its own key, in turn and at once", async () => {
    const va = createVerifyAfter({ tools: { t: tool }, apiKey: KEY_A, baseUrl: BASE });
    const runs = [va.run(), va.run({ apiKey: KEY_B }), va.run({ apiKey: KEY_C }), va.run()];
    await Promise.all(runs.map(oneCall));
    for (const r of runs) await oneCall(r); // a second call of each, after
    const keys = sent.map((s) => s.auth);
    expect(keys.filter((k) => k === `Bearer ${KEY_A}`)).toHaveLength(4);
    expect(keys.filter((k) => k === `Bearer ${KEY_B}`)).toHaveLength(2);
    expect(keys.filter((k) => k === `Bearer ${KEY_C}`)).toHaveLength(2);
    expect(keys).toHaveLength(8);
    for (const s of sent) expect(s.url.startsWith(`${BASE}/`)).toBe(true);
  });

  it("a refused per-run key makes no request at all, and the configured key is not sent in its place", async () => {
    const va = createVerifyAfter({ tools: { t: tool }, apiKey: KEY_A, baseUrl: BASE });
    const bad: unknown[] = [
      undefined,
      null,
      "",
      " ",
      "a b",
      "a\nb",
      "a\u0000b",
      5,
      true,
      {},
      [],
      ["x"],
    ];
    for (const k of bad) {
      expect(() => va.run({ apiKey: k as never }), String(k)).toThrow(RangeError);
    }
    expect(sent).toEqual([]);
    // the core is still sound afterwards
    await oneCall(va.run({ apiKey: KEY_B }));
    expect(sent.map((s) => s.auth)).toEqual([`Bearer ${KEY_B}`]);
  });

  it("an inherited apiKey (a polluted prototype) and a getter that answers differently choose no key", async () => {
    const va = createVerifyAfter({ tools: { t: tool }, apiKey: KEY_A, baseUrl: BASE });
    const inherited = Object.create({ apiKey: KEY_B, runId: "from-proto" }) as object;
    const r = va.run(inherited);
    await oneCall(r);
    Object.defineProperty(Object.prototype, "apiKey", { value: KEY_C, configurable: true });
    try {
      await oneCall(va.run());
      await oneCall(va.run({ runId: "r" }));
    } finally {
      delete (Object.prototype as { apiKey?: unknown }).apiKey;
    }
    // a getter: first read a valid key, any later read another; whichever it is, one key is used and it is a whole key
    let n = 0;
    const flip = {
      get apiKey(): string {
        n += 1;
        return n === 1 ? KEY_B : KEY_C;
      },
    };
    await oneCall(va.run(flip));
    const keys = sent.map((s) => s.auth);
    expect(keys.slice(0, 3)).toEqual([`Bearer ${KEY_A}`, `Bearer ${KEY_A}`, `Bearer ${KEY_A}`]);
    expect([`Bearer ${KEY_B}`, `Bearer ${KEY_C}`]).toContain(keys[3]);
    expect(keys).toHaveLength(4);
  });

  it("two cores in one process never share a key or a ledger", async () => {
    const a = createVerifyAfter({ tools: { t: tool }, apiKey: KEY_A, baseUrl: BASE });
    const b = createVerifyAfter({ tools: { t: tool }, apiKey: KEY_B, baseUrl: BASE });
    const ra = a.run({ runId: "same" });
    const rb = b.run({ runId: "same" });
    await Promise.all([oneCall(ra), oneCall(rb), oneCall(ra), oneCall(rb)]);
    expect(sent.map((s) => s.auth).sort()).toEqual(
      [KEY_A, KEY_A, KEY_B, KEY_B].map((k) => `Bearer ${k}`),
    );
    expect([ra.calls.length, rb.calls.length]).toEqual([2, 2]);
  });
});

describe("the options object is not trusted either", () => {
  it("a Proxy and a frozen object are read as plain ones; an odd key, a prototype key or a differently spelt one is a TypeError", () => {
    const base = { tools: { t: tool }, apiKey: KEY_A, baseUrl: BASE };
    const frozen = Object.freeze({ ...base });
    expect(() => createVerifyAfter(frozen)).not.toThrow();
    const proxy = new Proxy(base, {});
    expect(() => createVerifyAfter(proxy)).not.toThrow();
    for (const odd of ["__proto__", "constructor", "toString", "gate ", "GATE", "apikey"]) {
      expect(() => createVerifyAfter({ ...base, [odd]: "x" }), odd).toThrow(TypeError);
    }
    expect(() => createVerifyAfter(JSON.parse('{"__proto__":{"gate":"off"}}') as never)).toThrow();
    expect(({} as { gate?: unknown }).gate).toBeUndefined();
  });

  it("tools: a null prototype, an array, a class instance, a map of tools that is empty: refused with a RangeError", () => {
    class Tools {
      t = tool;
    }
    const bad: unknown[] = [Object.create(null), [tool], new Tools(), {}, "t", null, 5];
    for (const tools of bad)
      expect(() => createVerifyAfter({ tools: tools as never, apiKey: KEY_A })).toThrow(RangeError); // prettier-ignore
  });

  it("the tools map is copied: adding a tool to the caller's object afterwards adds none to the core", () => {
    const tools: Record<string, MappedTool> = { t: tool };
    const va = createVerifyAfter({ tools, apiKey: KEY_A, baseUrl: BASE, unmapped: "block" });
    tools["extra"] = { type: "notion.create_page", expected: () => ({}) };
    const r = va.run();
    expect(r.start("extra", {})).toMatchObject({ kind: "blocked" });
    expect(String(va)).toBe("VerifyAfter(tools=t, gate=required)");
  });
});

describe("nothing prints or throws a key or an address", () => {
  const SECRET_URL = "https://user:pa55w0rd-9z@api.example.com/";
  it("the printed forms of the core, a run and its port hold no key", () => {
    const va = createVerifyAfter({ tools: { t: tool }, apiKey: KEY_A, baseUrl: BASE });
    const r = va.run({ apiKey: KEY_B });
    for (const x of [
      va,
      r,
      (r as unknown as { port: object }).port,
      [va, r],
      { va, r },
      new Map([["k", va]]),
    ]) {
      const forms = [
        (x as { toString(): string }).toString(),
        JSON.stringify(x),
        inspect(x, { depth: null, showHidden: true, getters: true }),
        JSON.stringify(Object.getOwnPropertyNames(x)),
      ];
      for (const f of forms) for (const k of [KEY_A, KEY_B]) expect(f).not.toContain(k);
    }
  });

  it("the error of a bad option repeats neither the key nor the base URL it was given", () => {
    const attempts: (() => unknown)[] = [
      () => createVerifyAfter({ tools: { t: tool }, apiKey: `${KEY_A} x` }),
      () => createVerifyAfter({ tools: { t: tool }, apiKey: KEY_A, baseUrl: SECRET_URL }),
      () => createVerifyAfter({ tools: { t: tool }, apiKey: KEY_A, baseUrl: `${SECRET_URL}?k=${KEY_B}` }), // prettier-ignore
      () => createVerifyAfter({ tools: { t: tool }, apiKey: KEY_A, baseUrl: 5 as never }),
      () => createVerifyAfter({ tools: { t: tool }, apiKey: KEY_A, [KEY_B]: 1 }),
      () => createVerifyAfter({ tools: { t: tool }, apiKey: KEY_A }).run({ [KEY_C]: 1 }),
      () => createVerifyAfter({ tools: { t: tool }, apiKey: KEY_A }).run({ apiKey: `${KEY_C} ` }),
    ];
    for (const attempt of attempts) {
      let text: string;
      try {
        attempt();
        text = "no error";
      } catch (e) {
        text = `${String(e)} ${(e as Error).stack ?? ""}`;
      }
      for (const secret of ["pa55w0rd-9z", KEY_A, KEY_B, KEY_C]) expect(text).not.toContain(secret);
    }
  });
});
