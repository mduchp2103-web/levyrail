// ADR-033 §2.2–§2.4: the run handle. One POST per call, never a second for the same attempt, never
// an exception into the tool, never a tool run again (rule 5); only VERIFIED is VERIFIED (rule 6).
// Two runs with two ports stand for two orgs: they share nothing (rule 16 in this layer's form).
import { describe, expect, it } from "vitest";
import { LevyrailError, LevyrailNetworkError } from "../src/errors.js";
import {
  Run,
  argsKey,
  classifyError,
  outcomeOf,
  type MappedTool,
  type RunOptions,
  type VerificationsPort,
} from "../src/verify-after/run.js";

const NOW = Date.parse("2026-12-23T12:00:00.000Z");
const VID = "3f2c9d1e-5b7a-4c80-9a21-0d4e6f8a1b23";
const ACCOUNT = "01900000-0000-7000-8000-0000000000b1";

const page: MappedTool = {
  type: "notion.create_page",
  expected: (args) => ({ title: (args as { title: string }).title }),
  objectId: (_args, result) => (result as { id?: string }).id,
  account: (context) => (context as { account?: string } | undefined)?.account,
};

function port(answer: (body: Record<string, unknown>) => unknown) {
  const sent: { body: Record<string, unknown>; key: string }[] = [];
  const p: VerificationsPort = {
    create: (body, { idempotencyKey }) => {
      sent.push({ body, key: idempotencyKey });
      try {
        return Promise.resolve(answer(body));
      } catch (e) {
        return Promise.reject(e instanceof Error ? e : new Error(String(e)));
      }
    },
    get: () => Promise.reject(new Error("not used")),
  };
  return { p, sent };
}
const verified = () => ({ verification_id: VID, state: "done", verdict: "VERIFIED", code: null });
const run = (p: VerificationsPort, o: Partial<RunOptions> = {}) =>
  new Run({
    port: p,
    tools: { create_page: page },
    runId: "run-1",
    context: { account: ACCOUNT },
    source: "sdk_ts",
    unmapped: "allow",
    sinceMarginMs: 60_000,
    waitMs: 5_000,
    now: () => NOW,
    ...o,
  });

describe("one call", () => {
  it("sends one POST with the body of ADR-032 §3.2, and says VERIFIED", async () => {
    const { p, sent } = port(verified);
    const r = run(p);
    const call = r.before("create_page", { title: "Launch notes" }, { callId: "c1" });
    if (call === null) throw new Error("mapped");
    const o = await r.after(call, { id: "page-1" });
    expect(o).toEqual({ state: "VERIFIED", verification_id: VID, code: null, failed: null });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.body).toEqual({
      type: "notion.create_page",
      expected: { title: "Launch notes" },
      object: { id: "page-1" },
      account: ACCOUNT,
      since: "2026-12-23T11:59:00.000Z",
      tier: "lite",
      wait: "sync",
      external: { source: "sdk_ts", action_id: "c1" },
    });
    expect(sent[0]?.key).toMatch(/^lr-va-[0-9a-f]{64}$/);
    expect(r.line(call)).toBe(`[levyrail] VERIFIED notion.create_page (verification ${VID}).`);
  });

  it("never sends twice for one call, even when after is called again", async () => {
    const { p, sent } = port(verified);
    const r = run(p);
    const call = r.before("create_page", { title: "x" });
    if (call === null) throw new Error("mapped");
    await Promise.all([r.after(call, { id: "a" }), r.after(call, { id: "a" })]);
    await r.after(call, { id: "a" });
    expect(sent).toHaveLength(1);
  });

  it("sends nothing when the tool failed, and after then changes nothing", async () => {
    const { p, sent } = port(verified);
    const r = run(p);
    const call = r.before("create_page", { title: "x" });
    if (call === null) throw new Error("mapped");
    expect(r.toolFailed(call)).toEqual({ state: "NOT_CHECKED", reason: "tool_failed" });
    await r.after(call, { id: "a" });
    expect(sent).toHaveLength(0);
  });

  it("takes wait async when waitMs is 0, and a trace id only in W3C form", async () => {
    const { p, sent } = port(verified);
    const r = run(p, { waitMs: 0 });
    const call = r.before("create_page", { title: "x" }, { traceId: "a".repeat(32) });
    if (call === null) throw new Error("mapped");
    await r.after(call, { id: "a" });
    expect(sent[0]?.body.wait).toBe("async");
    expect(sent[0]?.body.external).toMatchObject({ trace_id: "a".repeat(32) });
  });

  it("returns null for an unmapped tool, including one named like a prototype key", () => {
    const r = run(port(verified).p);
    expect(r.before("other", {})).toBeNull();
    expect(r.before("__proto__", {})).toBeNull();
    expect(r.before("toString", {})).toBeNull();
  });
});

describe("after never throws into the tool", () => {
  it.each([
    [
      "expected throws",
      {
        ...page,
        expected: () => {
          throw new Error("secret");
        },
      },
    ],
    ["expected is not an object", { ...page, expected: () => "x" as never }],
    ["no object id", { ...page, objectId: () => "" }],
    ["account is not text", { ...page, account: () => 7 as never }],
  ])("%s → map_error, nothing sent", async (_n, tool) => {
    const { p, sent } = port(verified);
    const r = run(p, { tools: { create_page: tool } });
    const call = r.before("create_page", { title: "x" });
    if (call === null) throw new Error("mapped");
    expect(await r.after(call, { id: "a" })).toEqual({ state: "NOT_CHECKED", reason: "map_error" });
    expect(sent).toHaveLength(0);
  });

  it.each([
    ["the network", new LevyrailNetworkError("x" as never), "levyrail_unavailable"],
    ["a plain error of the port", new Error("boom"), "rejected"],
  ])("%s → NOT_CHECKED", async (_n, error, reason) => {
    const { p } = port(() => {
      throw error;
    });
    const r = run(p);
    const call = r.before("create_page", { title: "x" });
    if (call === null) throw new Error("mapped");
    expect((await r.after(call, { id: "a" })).reason).toBe(reason);
  });

  it("leaves no account out of the body when the context has none", async () => {
    const { p, sent } = port(verified);
    const r = run(p, { context: {} });
    const call = r.before("create_page", { title: "x" });
    if (call === null) throw new Error("mapped");
    await r.after(call, { id: "a" });
    expect(sent[0]?.body).not.toHaveProperty("account");
  });
});

describe("the server's answer (only VERIFIED is VERIFIED)", () => {
  it.each([
    [{ verification_id: VID, verdict: "MISMATCH", code: "title", failed: "title" }, "MISMATCH"],
    [{ verification_id: VID, verdict: null, state: "reading" }, "READING"],
    [{ verification_id: VID, verdict: "verified" }, "NOT_CHECKED"],
    [{ verdict: "VERIFIED" }, "NOT_CHECKED"],
    [{ verification_id: "has space", verdict: "VERIFIED" }, "NOT_CHECKED"],
    [null, "NOT_CHECKED"],
    ["VERIFIED", "NOT_CHECKED"],
  ])("%j → %s", (answer, state) => {
    expect(outcomeOf(answer).state).toBe(state);
  });

  it("does not echo a code that is not a code", () => {
    const o = outcomeOf({ verification_id: VID, verdict: "UNVERIFIABLE", code: "Launch notes" });
    expect(o.code).toBeNull();
  });

  it("reads an answer whose getter throws as no answer", () => {
    const answer = {
      verification_id: VID,
      get verdict(): string {
        throw new Error("x");
      },
    };
    expect(outcomeOf(answer)).toMatchObject({ state: "NOT_CHECKED", code: "invalid_response" });
  });
});

describe("refusals classified (ADR-033 §2.3)", () => {
  const err = (status: number, code: string) =>
    new LevyrailError({ status, code, title: "t", retryable: false } as never);
  it.each([
    [401, "unauthorized", "unauthorized"],
    [403, "forbidden_scope", "unauthorized"],
    [429, "quota_exceeded", "quota_exceeded"],
    [429, "rate_limited", "levyrail_unavailable"],
    [503, "service_unavailable", "levyrail_unavailable"],
    [408, "request_timeout", "levyrail_unavailable"],
    [422, "invalid_since", "rejected"],
  ])("%i %s → %s", (status, code, reason) => {
    expect(classifyError(err(status, code)).reason).toBe(reason);
  });

  it("reads a port's timeout as Levyrail unavailable, as Python's TimeoutError", () => {
    const timeout = new Error("timed out");
    timeout.name = "TimeoutError";
    expect(classifyError(timeout).reason).toBe("levyrail_unavailable");
    expect(classifyError(new TypeError("bad")).reason).not.toBe("levyrail_unavailable");
  });
});

describe("the guard (ADR-033 §2.4)", () => {
  it("keys arguments the canonical form refuses by sorted keys, so a reordered repeat is refused", () => {
    const a = { n: { k: 1, j: 2 }, u: undefined, z: 1 };
    const b = { z: 1, u: undefined, n: { j: 2, k: 1 } };
    expect(argsKey(a)).toBe(argsKey(b));
    const r = run(port(verified).p);
    const first = r.start("create_page", a);
    if (first === null || "kind" in first) throw new Error("a call");
    expect(r.start("create_page", b)).toMatchObject({ kind: "repeat" });
  });

  it("sends a deep copy of expected: a later change to the arguments never reaches it", async () => {
    const nested: MappedTool = { type: "notion.update_page", expected: (args) => args as never };
    const { p, sent } = port(verified);
    const r = run(p, { tools: { update: nested } });
    const args = { properties: { title: "x" } };
    const call = r.start("update", args);
    if (call === null || "kind" in call) throw new Error("a call");
    await r.after(call, {});
    args.properties.title = "changed";
    expect(sent[0]?.body.expected).toEqual({ properties: { title: "x" } });
  });

  it("refuses an exact repeat of a call that is not VERIFIED, and allows one after VERIFIED", async () => {
    const answers = [
      { verification_id: VID, verdict: "NOT_FOUND", code: "page_not_found" },
      verified(),
    ];
    const { p } = port(() => answers.shift());
    const r = run(p);
    const first = r.start("create_page", { title: "x" });
    if (first === null || "kind" in first) throw new Error("a call");
    expect(r.start("create_page", { title: "x" })).toMatchObject({ kind: "repeat" });
    await r.after(first, { id: "a" });
    expect(r.start("create_page", { title: "x" })).toMatchObject({ kind: "repeat" });
    const other = r.start("create_page", { title: "y" });
    if (other === null || "kind" in other) throw new Error("a call");
    await r.after(other, { id: "b" });
    expect(r.start("create_page", { title: "y" })).not.toHaveProperty("kind");
  });

  it("blocks an unmapped tool under block, except a declared read-only one", () => {
    const r = run(port(verified).p, { unmapped: "block", readOnly: ["search"] });
    expect(r.start("delete_everything", {})).toMatchObject({
      kind: "blocked",
      message: "[levyrail] `delete_everything` is not a verified tool: blocked.",
    });
    expect(r.start("search", {})).toBeNull();
  });

  it("lets a tool with allowRepeat run again", () => {
    const r = run(port(verified).p, { tools: { create_page: { ...page, allowRepeat: true } } });
    r.start("create_page", { title: "x" });
    expect(r.start("create_page", { title: "x" })).not.toHaveProperty("kind");
  });

  it("gives a replayed call id a new attempt, so a new key", async () => {
    const { p, sent } = port(verified);
    const r = run(p, { tools: { create_page: { ...page, allowRepeat: true } } });
    for (let i = 0; i < 2; i++) {
      const c = r.before("create_page", { title: "x" }, { callId: "same" });
      if (c === null) throw new Error("mapped");
      await r.after(c, { id: "a" });
    }
    expect(sent[0]?.key).not.toBe(sent[1]?.key);
  });
});

describe("two runs share nothing", () => {
  it("keeps each ledger and each port apart", async () => {
    const a = port(verified);
    const b = port(verified);
    const ra = run(a.p, { runId: "run-a", context: { account: ACCOUNT } });
    const rb = run(b.p, {
      runId: "run-b",
      context: { account: "01900000-0000-7000-8000-0000000000b2" },
    });
    const ca = ra.start("create_page", { title: "x" });
    // the same arguments in another run are not a repeat
    const cb = rb.start("create_page", { title: "x" });
    if (ca === null || "kind" in ca || cb === null || "kind" in cb) throw new Error("calls");
    await ra.after(ca, { id: "a" });
    await rb.after(cb, { id: "a" });
    expect([a.sent.length, b.sent.length]).toEqual([1, 1]);
    expect(a.sent[0]?.body.account).not.toBe(b.sent[0]?.body.account);
    expect(a.sent[0]?.key).not.toBe(b.sent[0]?.key);
  });
});

describe("no content where it is not needed", () => {
  it("keeps the arguments off the ledger entry and off the run's text", () => {
    const r = run(port(verified).p);
    const call = r.before("create_page", { title: "secret title" });
    expect(JSON.stringify(call)).not.toContain("secret title");
    expect(String(r)).toBe("Run(run-1, calls=1)");
  });

  it("keys arguments that cannot be canonicalised, without throwing", () => {
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    expect(argsKey(loop)).toBe("<unkeyable>");
    expect(argsKey(undefined)).toBe("[null]");
  });

  it("refuses bad timing options", () => {
    expect(() => run(port(verified).p, { sinceMarginMs: -1 })).toThrow(RangeError);
    expect(() => run(port(verified).p, { waitMs: 10_001 })).toThrow(RangeError);
    expect(() => run(port(verified).p, { waitMs: Number.NaN })).toThrow(RangeError);
  });
});

describe("first pass of #1964 (C11, 8006804051)", () => {
  it("B1: an undefined in expected is a map error, never a narrower check (rule 6)", async () => {
    const { p, sent } = port(verified);
    const loose: MappedTool = {
      type: "notion.update_page",
      expected: (args) => ({ properties: { Title: "t", Status: (args as { s?: string }).s } }),
      objectId: () => "page-1",
    };
    const r = run(p, { tools: { update_page: loose } });
    const call = r.before("update_page", {});
    if (call === null) throw new Error("mapped");
    expect(await r.after(call, {})).toEqual({ state: "NOT_CHECKED", reason: "map_error" });
    expect(sent).toHaveLength(0);
  });

  it("B1: a non-finite number in expected is a map error too", async () => {
    const { p, sent } = port(verified);
    const nan: MappedTool = { ...page, expected: () => ({ title: "x", n: Number.NaN }) };
    const r = run(p, { tools: { create_page: nan } });
    const call = r.before("create_page", { title: "x" });
    if (call === null) throw new Error("mapped");
    expect(await r.after(call, { id: "a" })).toEqual({ state: "NOT_CHECKED", reason: "map_error" });
    expect(sent).toHaveLength(0);
  });

  it("S2: two bigint arguments that differ are two calls, not a repeat", () => {
    expect(argsKey({ amount: 1n })).not.toBe(argsKey({ amount: 2n }));
    expect(argsKey({ amount: 1n })).toBe(argsKey({ amount: 1n }));
    const { p } = port(verified);
    const r = run(p);
    expect(r.start("create_page", { title: "x", n: 1n })).not.toHaveProperty("kind");
    expect(r.start("create_page", { title: "x", n: 2n })).not.toHaveProperty("kind");
  });

  it("S3: since is taken in before, from the clock then, not when after runs", async () => {
    let clock = NOW;
    const { p, sent } = port(verified);
    const r = run(p, { now: () => clock, sinceMarginMs: 0 });
    const call = r.before("create_page", { title: "x" });
    if (call === null) throw new Error("mapped");
    clock = NOW + 3_600_000;
    await r.after(call, { id: "a" });
    expect(sent[0]?.body.since).toBe("2026-12-23T12:00:00.000Z");
  });

  it("S3: a repeat of a call whose tool failed is refused (its outcome is unknown, rule 5)", () => {
    const { p } = port(verified);
    const r = run(p);
    const first = r.start("create_page", { title: "x" });
    if (first === null || "kind" in first) throw new Error("a call");
    r.toolFailed(first);
    expect(r.start("create_page", { title: "x" })).toMatchObject({ kind: "repeat" });
  });
});

describe("C4's gate on #1964 (8025058458)", () => {
  class Props {
    a = 1;
    get title(): string {
      return "t";
    }
  }
  it.each([
    ["a class instance (its getter would be dropped by a clone)", () => ({ props: new Props() })],
    ["a Map", () => ({ props: new Map([["title", "t"]]) })],
    ["a Date", () => ({ when: new Date(0) })],
    ["a class instance at the top", () => new Props() as unknown as Record<string, unknown>],
  ])("B1: %s in expected is a map error, nothing sent (rule 6)", async (_n, make) => {
    const { p, sent } = port(verified);
    const tool: MappedTool = { ...page, expected: make };
    const r = run(p, { tools: { create_page: tool } });
    const call = r.before("create_page", { title: "x" });
    if (call === null) throw new Error("mapped");
    expect(await r.after(call, { id: "a" })).toEqual({ state: "NOT_CHECKED", reason: "map_error" });
    expect(sent).toHaveLength(0);
  });
});
