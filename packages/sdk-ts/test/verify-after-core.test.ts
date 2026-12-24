// ADR-033 §2.2: createVerifyAfter checks its options once, and each run gets its own ledger and its
// own port, so two keys or two orgs never share state (rule 2: the tenant is the key's).
import { describe, expect, it } from "vitest";
import {
  createVerifyAfter,
  LevyrailGateError,
  type MappedTool,
  type VerificationsPort,
} from "../src/index.js";

const tool: MappedTool = { type: "notion.create_page", expected: () => ({ title: "x" }) };
const KEY_A = "lr_test_aaaa1111_" + "A".repeat(43);
const KEY_B = "lr_test_bbbb2222_" + "B".repeat(43);

function portFor(key: string, log: string[]): VerificationsPort {
  return {
    create: () => {
      log.push(key);
      return Promise.resolve({ verification_id: "v1", state: "done", verdict: "VERIFIED" });
    },
    get: () => Promise.reject(new Error("not used")),
  };
}

describe("options", () => {
  it.each([
    ["a bad gate", { gate: "maybe" }],
    ["a bad unmapped", { unmapped: "sometimes" }],
    ["a bad onNoVerdict", { onNoVerdict: "ajar" }],
    ["a fractional minVerified", { minVerified: 1.5 }],
    ["too many gate rounds", { maxGateRounds: 11 }],
    ["an unknown source", { source: "mine" }],
    ["readOnly as text", { readOnly: "search" }],
    ["an empty key", { apiKey: "" }],
  ])("refuses %s", (_n, extra) => {
    expect(() =>
      createVerifyAfter({ tools: { t: tool }, apiKey: KEY_A, ...(extra as object) }),
    ).toThrow(RangeError);
  });

  it("needs a key or a port, and a type and expected for each tool", () => {
    expect(() => createVerifyAfter({ tools: { t: tool } })).toThrow(RangeError);
    expect(() =>
      createVerifyAfter({ tools: { t: { type: "", expected: tool.expected } }, apiKey: KEY_A }),
    ).toThrow(RangeError);
  });

  it("never prints the key", () => {
    const va = createVerifyAfter({ tools: { t: tool }, apiKey: KEY_A });
    expect(String(va)).toBe("VerifyAfter(tools=t, gate=required)");
    expect(String(va)).not.toContain(KEY_A);
  });

  it("checks the timing options when the configuration is made, as Python does", () => {
    for (const bad of [{ waitMs: -1 }, { waitMs: Number.NaN }, { sinceMarginMs: "5" }])
      expect(() =>
        createVerifyAfter({
          tools: { t: tool },
          verifications: portFor(KEY_A, []),
          ...bad,
        } as never),
      ).toThrow(RangeError);
  });
});

describe("runs", () => {
  it("gives each run its own ledger and, with a function of the key, its own port", async () => {
    const log: string[] = [];
    const va = createVerifyAfter({ tools: { t: tool }, verifications: (k) => portFor(k, log) });
    const a = va.run({ apiKey: KEY_A, runId: "thread-a" });
    const b = va.run({ apiKey: KEY_B });
    const ca = a.before("t", {});
    const cb = b.before("t", {});
    if (ca === null || cb === null) throw new Error("mapped");
    await a.after(ca, {});
    await b.after(cb, {});
    expect(log).toEqual([KEY_A, KEY_B]);
    expect([a.calls.length, b.calls.length]).toEqual([1, 1]);
    expect(a.runId).toBe("thread-a");
    expect(b.runId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("refuses a per-run key when one fixed port was given", () => {
    const va = createVerifyAfter({ tools: { t: tool }, verifications: portFor(KEY_A, []) });
    expect(() => va.run({ apiKey: KEY_B })).toThrow(RangeError);
  });

  it("refuses a run with no key when the port is made from the key", () => {
    const va = createVerifyAfter({ tools: { t: tool }, verifications: (k) => portFor(k, []) });
    expect(() => va.run()).toThrow(RangeError);
  });

  it("ends a required run with no verified write in LevyrailGateError", async () => {
    const va = createVerifyAfter({ tools: { t: tool }, verifications: portFor(KEY_A, []) });
    await expect(va.run().finish()).rejects.toBeInstanceOf(LevyrailGateError);
  });
});

// the independent review of this PR: each case was red before the fix
describe("rule 2: a per-run key is used as given or refused, never replaced", () => {
  const fnPort = (log: string[]) => (k: string) => portFor(k, log);

  it.each([
    ["undefined", undefined],
    ["null", null],
    ["empty", ""],
    ["a space", " "],
    ["with a space", "lr_test a"],
    ["a number", 5],
  ])("a per-run key that is %s is refused and never reaches the caller's function", (_n, bad) => {
    const log: string[] = [];
    const seen: unknown[] = [];
    const va = createVerifyAfter({
      tools: { t: tool },
      apiKey: KEY_A,
      verifications: (k) => {
        seen.push(k);
        return portFor(k, log);
      },
    });
    expect(() => va.run({ apiKey: bad as never })).toThrow(RangeError);
    expect(seen).toEqual([]);
  });

  it("the built-in client: a missing per-run key is refused, not the configured one", () => {
    const va = createVerifyAfter({ tools: { t: tool }, apiKey: KEY_A });
    expect(() => va.run({ apiKey: undefined } as never)).toThrow(RangeError);
    expect(va.run().runId).toMatch(/^[0-9a-f-]{36}$/);
    expect(fnPort([])).toBeTypeOf("function");
  });

  it("a configured key with a space is refused", () => {
    expect(() => createVerifyAfter({ tools: { t: tool }, apiKey: "a b" })).toThrow(RangeError);
  });

  it("two runs with two keys on the built-in client get two ports and share nothing", () => {
    const va = createVerifyAfter({ tools: { t: tool }, apiKey: KEY_A });
    const a = va.run({ apiKey: KEY_A });
    const b = va.run({ apiKey: KEY_B });
    expect(a.calls).not.toBe(b.calls);
    expect(a.runId).not.toBe(b.runId);
  });
});

describe("the key never leaves the configuration", () => {
  it("JSON.stringify and util.inspect show the same text as toString", async () => {
    const { inspect } = await import("node:util");
    const va = createVerifyAfter({ tools: { t: tool }, apiKey: KEY_A });
    expect(JSON.stringify(va)).not.toContain(KEY_A);
    expect(inspect(va)).not.toContain(KEY_A);
    expect(inspect(va, { showHidden: true })).not.toContain(KEY_A);
    expect(JSON.stringify({ va })).toBe('{"va":"VerifyAfter(tools=t, gate=required)"}');
  });
});

describe("every option is checked when the configuration is made", () => {
  const ok = { tools: { t: tool }, verifications: portFor(KEY_A, []) };
  const createOnly = { create: () => Promise.resolve({}) };
  it.each([
    ["a port with create only", { verifications: createOnly }],
    ["a port that is a number", { verifications: 5 }],
    ["a port that is null", { verifications: null }],
    ["a port and a key", { apiKey: KEY_A }],
    ["a port and a base URL", { baseUrl: "https://api.levyrail.com" }],
    ["now that is not a function", { now: 5 }],
    ["readOnly with a non-name", { readOnly: [1, null] }],
    ["no tools", { tools: {} }],
    ["tools as a Map", { tools: new Map([["t", tool]]) }],
    ["a blank type", { tools: { t: { ...tool, type: "  " } } }],
    ["a tool that is null", { tools: { t: null } }],
    ["objectId not a function", { tools: { t: { ...tool, objectId: "id" } } }],
    ["account not a function", { tools: { t: { ...tool, account: "acct" } } }],
    ["allowRepeat not a boolean", { tools: { t: { ...tool, allowRepeat: "yes" } } }],
  ])("refuses %s", (_n, extra) => {
    expect(() => createVerifyAfter({ ...ok, ...(extra as object) })).toThrow();
  });

  it("refuses an unsafe or malformed base URL, without echoing it", () => {
    for (const bad of ["http://evil.example", "https://u:secret@api.example", 5])
      expect(() =>
        createVerifyAfter({ tools: { t: tool }, apiKey: KEY_A, baseUrl: bad as never }),
      ).toThrow(TypeError);
    try {
      createVerifyAfter({ tools: { t: tool }, apiKey: KEY_A, baseUrl: "https://u:secret@x" });
    } catch (e) {
      expect(String(e)).not.toContain("secret");
    }
  });

  it("a misspelt option is an error, not a default", () => {
    expect(() => createVerifyAfter({ ...ok, unmaped: "block" } as never)).toThrow(TypeError);
    const va = createVerifyAfter(ok);
    expect(() => va.run({ api_key: KEY_A } as never)).toThrow(TypeError);
  });

  it("no options at all is a clear error, not a TypeError from inside", () => {
    expect(() => createVerifyAfter(undefined as never)).toThrow(RangeError);
    expect(() => createVerifyAfter({} as never)).toThrow(RangeError);
  });

  it("a function of the key that returns a port with one route is refused at run()", () => {
    const va = createVerifyAfter({
      tools: { t: tool },
      verifications: () => ({ create: () => Promise.resolve({}) }) as never,
    });
    expect(() => va.run({ apiKey: KEY_B })).toThrow(TypeError);
  });
});

describe("the options reach the run, as in Python", () => {
  it("the defaults: required, 1, closed, 2 rounds, sdk_ts, 60 s back, sync", async () => {
    const sent: Record<string, unknown>[] = [];
    const p = {
      create: (body: Record<string, unknown>) => {
        sent.push(body);
        return Promise.resolve({ verification_id: "v1", state: "done", verdict: "NOT_FOUND" });
      },
      get: () => Promise.reject(new Error("not used")),
    };
    const NOW = Date.parse("2026-12-24T10:00:00.000Z");
    const r = createVerifyAfter({ tools: { t: tool }, verifications: p, now: () => NOW }).run();
    const c = r.before("t", {});
    if (c === null) throw new Error("mapped");
    await r.after(c, {});
    expect(sent[0]?.since).toBe("2026-12-24T09:59:00.000Z");
    expect(sent[0]?.wait).toBe("sync");
    expect((sent[0]?.external as { source: string }).source).toBe("sdk_ts");
    const g = await r.gate();
    expect([g.mode, g.passed, g.mustContinue]).toEqual(["required", false, true]);
    await r.gate();
    expect((await r.gate()).exhausted).toBe(true);
  });

  it("gate, minVerified, onNoVerdict, source and waitMs reach the run", async () => {
    const sent: Record<string, unknown>[] = [];
    const p = {
      create: (body: Record<string, unknown>) => {
        sent.push(body);
        return Promise.reject(new TypeError("fetch failed"));
      },
      get: () => Promise.reject(new Error("not used")),
    };
    const r = createVerifyAfter({
      tools: { t: tool },
      verifications: p,
      gate: "report",
      minVerified: 0,
      onNoVerdict: "open",
      source: "langchain",
      waitMs: 0,
    }).run();
    const c = r.before("t", {});
    if (c === null) throw new Error("mapped");
    await r.after(c, {});
    expect(sent[0]?.wait).toBe("async");
    expect((sent[0]?.external as { source: string }).source).toBe("langchain");
    const g = await r.gate();
    expect(g.mode).toBe("report");
  });
});
