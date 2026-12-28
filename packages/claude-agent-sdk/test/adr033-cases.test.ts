// The rest of ADR-033 §4 through the hooks (cases 7, 8, 11, 17, 18, 19), and the review's cases: the
// per-run options are read once, and a write the pre hook never recorded cannot pass the gate.
import { LevyrailError, LevyrailGateError, LevyrailNetworkError } from "@levyrail/sdk";
import type { VerificationsPort } from "@levyrail/sdk";
import { describe, expect, it } from "vitest";
import { levyrailHooks, type HookCallback, type HookJSONOutput } from "../src/index.js";

const NOW = Date.parse("2026-12-24T12:00:00.000Z");
const TOOL = "mcp__notion__create_page";
const id = (n: number) => `3f2c9d1e-5b7a-4c80-9a21-0d4e6f8a1b${String(n).padStart(2, "0")}`;
const v = (verdict: string, n: number, code: string | null = null) => ({
  verification_id: id(n),
  state: "done",
  verdict,
  code,
  failed: verdict === "MISMATCH" ? code : null,
});
const refused = (status: number, code: string) =>
  new LevyrailError({ status, code, retryable: false, attempts: 1 });
const offline = () =>
  new LevyrailNetworkError({ timedOut: false, outcomeUnknown: true, attempts: 3 });

/** Each create or get answers the next entry; an Error is a rejection. */
function port(creates: unknown[], gets: unknown[] = []) {
  const sent: { body: Record<string, unknown>; key: string }[] = [];
  const next = (list: unknown[]) => {
    const x = list.shift();
    return x instanceof Error ? Promise.reject(x) : Promise.resolve(x);
  };
  const p: VerificationsPort = {
    create: (body, { idempotencyKey }) => {
      sent.push({ body: structuredClone(body), key: idempotencyKey });
      return next(creates);
    },
    get: () => next(gets),
  };
  return { p, sent };
}
/** What the real hook receives from an MCP tool: the result's content array. */
const content = (pageId: string) => [{ type: "text", text: JSON.stringify({ id: pageId }) }];
const tools = {
  [TOOL]: {
    type: "notion.create_page",
    expected: (args: unknown) => ({ title: (args as { title: string }).title }),
    objectId: (_a: unknown, result: unknown) =>
      (JSON.parse((result as { text: string }[])[0]?.text ?? "") as { id: string }).id,
  },
};
const base = { tools, now: () => NOW };
type Hooks = ReturnType<typeof levyrailHooks>;
const fire = (
  h: { hooks: HookCallback[] } | undefined,
  input: Record<string, unknown>,
): Promise<HookJSONOutput> =>
  (h?.hooks[0] as HookCallback)(
    { session_id: "s-1", ...input } as Parameters<HookCallback>[0],
    undefined,
    { signal: new AbortController().signal },
  );
const pre = (lr: Hooks, title: string, useId: string, extra = {}) =>
  fire(lr.hooks.PreToolUse[0], {
    hook_event_name: "PreToolUse",
    tool_name: TOOL,
    tool_input: { title },
    tool_use_id: useId,
    ...extra,
  });
const post = (lr: Hooks, title: string, useId: string, extra = {}) =>
  fire(lr.hooks.PostToolUse[0], {
    hook_event_name: "PostToolUse",
    tool_name: TOOL,
    tool_input: { title },
    tool_response: content("p1"),
    tool_use_id: useId,
    ...extra,
  });
async function write(lr: Hooks, title: string, useId: string, extra = {}) {
  expect(await pre(lr, title, useId, extra)).toEqual({});
  return post(lr, title, useId, extra);
}
const stop = (lr: Hooks) => fire(lr.hooks.Stop[0], { hook_event_name: "Stop" });

describe("no verdict (§4 cases 7, 8)", () => {
  it.each([
    [refused(400, "validation_failed"), "rejected"],
    [refused(401, "unauthorized"), "unauthorized"],
    [refused(403, "forbidden_scope"), "unauthorized"],
    [refused(404, "not_found"), "rejected"],
    [refused(409, "idempotency_key_mismatch"), "rejected"],
    [refused(422, "invalid_since"), "rejected"],
    [refused(422, "object_required"), "rejected"],
    [refused(422, "sandbox_not_verifiable"), "rejected"],
    [refused(418, "teapot"), "rejected"],
    [refused(429, "quota_exceeded"), "quota_exceeded"],
  ])("%s: the hook does not throw, and the gate fails in both modes", async (e, reason) => {
    for (const onNoVerdict of ["closed", "open"] as const) {
      const lr = levyrailHooks({
        ...base,
        verifications: port([e, e, e, e]).p,
        onNoVerdict,
        minVerified: 0,
      });
      await write(lr, "A", "t1");
      expect(lr.run?.calls[0]?.outcome).toMatchObject({ state: "NOT_CHECKED", reason });
      await expect(lr.finish()).rejects.toBeInstanceOf(LevyrailGateError);
    }
  });

  it.each([
    // A spent quota is in the table above: it fails the gate in both modes (§2.3).
    [offline(), "levyrail_unavailable"],
  ])("%s: closed fails the gate; open lets it through as not checked", async (e, reason) => {
    const at = async (onNoVerdict: "closed" | "open") => {
      const lr = levyrailHooks({
        ...base,
        verifications: port([e]).p,
        onNoVerdict,
        minVerified: 0,
      });
      await write(lr, "A", "t1");
      expect(lr.run?.calls[0]?.outcome).toMatchObject({ state: "NOT_CHECKED", reason });
      return lr;
    };
    await expect((await at("closed")).finish()).rejects.toBeInstanceOf(LevyrailGateError);
    const g = await (await at("open")).finish();
    expect([g.passed, g.verified, g.notChecked]).toEqual([true, 0, [TOOL]]);
  });

  it("the same session id in a new handle sends a new key", async () => {
    const keys: (string | undefined)[] = [];
    for (const now of [NOW, NOW + 5]) {
      const { p, sent } = port([v("VERIFIED", 1)]);
      await write(levyrailHooks({ tools, now: () => now, verifications: p }), "A", "t1");
      keys.push(sent[0]?.key);
    }
    expect(keys[0]).not.toBe(keys[1]);
  });
});

describe("the gate's evidence (§4 cases 11, 17, 18, 19)", () => {
  it("minVerified 1: a run whose only write went through an unmapped tool does not pass", async () => {
    const lr = levyrailHooks({ ...base, verifications: port([]).p });
    await write(lr, "A", "t1", { tool_name: "Bash" });
    expect(await stop(lr)).toMatchObject({ decision: "block" });
    await expect(lr.finish()).rejects.toBeInstanceOf(LevyrailGateError);
  });

  it("streamed: with no stop hook left to block, finish() ends the run in LevyrailGateError", async () => {
    const nf = () => v("NOT_FOUND", 1, "page_not_found");
    const lr = levyrailHooks({
      ...base,
      verifications: port([nf(), nf()]).p,
      maxGateRounds: 0,
    });
    await write(lr, "A", "t1");
    expect(await stop(lr)).toEqual({}); // the text is out already
    await expect(lr.finish()).rejects.toBeInstanceOf(LevyrailGateError);
  });

  it.each(["NOT_FOUND", "MISMATCH", "PENDING", "UNVERIFIABLE"])(
    "a stored %s stays the outcome when the next attempt gets no answer, even under open",
    async (verdict) => {
      for (const e of [offline(), refused(429, "quota_exceeded")]) {
        const { p, sent } = port([v(verdict, 1, "title"), e, e, e]);
        const lr = levyrailHooks({ ...base, verifications: p, onNoVerdict: "open" });
        await write(lr, "A", "t1");
        expect(await stop(lr)).toMatchObject({ decision: "block" });
        expect(await stop(lr)).toMatchObject({ decision: "block" });
        expect(sent.length).toBeGreaterThan(1);
        expect(lr.run?.calls[0]?.outcome).toMatchObject({ state: verdict });
        await expect(lr.finish()).rejects.toBeInstanceOf(LevyrailGateError);
      }
    },
  );

  it("two writes that share one verification id count once", async () => {
    const lr = levyrailHooks({
      ...base,
      verifications: port([v("VERIFIED", 1), v("VERIFIED", 1)]).p,
      minVerified: 2,
    });
    await write(lr, "A", "t1");
    await write(lr, "B", "t2");
    await expect(lr.finish()).rejects.toMatchObject({ result: { verified: 1 } });
  });

  it("a GET that answers about another verification leaves the call READING", async () => {
    const reading = { verification_id: id(1), state: "reading", verdict: null };
    const lr = levyrailHooks({ ...base, verifications: port([reading], [v("VERIFIED", 2)]).p });
    await write(lr, "A", "t1");
    await expect(lr.finish()).rejects.toMatchObject({
      result: { calls: [{ state: "READING" }] },
    });
  });
});

describe("the per-run options are read once, when the handle is made (rules 2 and 16)", () => {
  const A = "lr_test_org_a";
  const B = "lr_test_org_b";
  /** A port per key; `sent` lists which key each request went out with. */
  function host() {
    const sent: string[] = [];
    const factory = (key: string): VerificationsPort => ({
      create: () => {
        sent.push(key);
        return Promise.resolve(v("VERIFIED", sent.length));
      },
      get: () => Promise.reject(new Error("no read expected")),
    });
    return { sent, factory };
  }

  it("another key put in the same object before the first hook is not used", async () => {
    const { sent, factory } = host();
    const run: { apiKey?: string } = { apiKey: A };
    const lr = levyrailHooks({ ...base, verifications: factory }, run);
    run.apiKey = B;
    await write(lr, "A", "t1");
    expect(sent).toEqual([A]);
  });

  it("a key removed from the object does not fall back to the default key", async () => {
    const { sent, factory } = host();
    const run: { apiKey?: string } = { apiKey: A };
    const lr = levyrailHooks({ ...base, apiKey: B, verifications: factory }, run);
    delete run.apiKey;
    await write(lr, "A", "t1");
    expect(sent).toEqual([A]);
  });

  it("a subagent opened after a change uses the handle's key", async () => {
    const { sent, factory } = host();
    const run: { apiKey?: string } = { apiKey: A };
    const lr = levyrailHooks({ ...base, verifications: factory }, run);
    await write(lr, "A", "t1");
    run.apiKey = B;
    await write(lr, "B", "t2", { agent_id: "sub-1" });
    expect(sent).toEqual([A, A]);
  });

  it("the context and the run id are the handle's too, in the main run and in a subagent", async () => {
    const { p, sent } = port([v("VERIFIED", 1), v("VERIFIED", 2)]);
    const [a, b] = ["01900000-0000-7000-8000-0000000000aa", "01900000-0000-7000-8000-0000000000bb"];
    const withAccount = {
      [TOOL]: { ...tools[TOOL], account: (c: unknown) => (c as { account: string }).account },
    } as Parameters<typeof levyrailHooks>[0]["tools"];
    const run: { runId: string; context: unknown } = { runId: "run-a", context: { account: a } };
    const lr = levyrailHooks({ tools: withAccount, now: () => NOW, verifications: p }, run);
    run.context = { account: b };
    run.runId = "run-b";
    await write(lr, "A", "t1");
    await write(lr, "B", "t2", { agent_id: "sub-1" });
    expect(sent.map((s) => s.body.account)).toEqual([a, a]);
    expect(lr.run?.runId).toBe("run-a");
    expect(lr.subagentRuns.get("sub-1")?.runId).toBe("run-a/sub-1");
  });

  it("an apiKey given as undefined is refused, never replaced by the default key", () => {
    const { factory } = host();
    expect(() =>
      levyrailHooks({ ...base, apiKey: B, verifications: factory }, {
        apiKey: undefined,
      } as never),
    ).toThrow(RangeError);
  });

  it("an option changed after the handle is made does not turn blocking off", async () => {
    const options = { ...base, verifications: port([]).p, unmapped: "block" as "block" | "allow" };
    const lr = levyrailHooks(options);
    options.unmapped = "allow";
    expect(lr.hooks.PreToolUse[0]?.onFailure).toBe("block");
    expect(await pre(lr, "A", "t1", { tool_name: "Bash" })).toMatchObject({
      hookSpecificOutput: { permissionDecision: "deny" },
    });
  });
});

describe("inputs that could slip past the ledger", () => {
  it("unmapped block: an input with no tool name or no tool_use_id is denied", async () => {
    const lr = levyrailHooks({ ...base, verifications: port([]).p, unmapped: "block" });
    for (const missing of [{ tool_use_id: undefined }, { tool_name: undefined }])
      expect(await pre(lr, "A", "t1", missing)).toMatchObject({
        hookSpecificOutput: { permissionDecision: "deny" },
      });
  });

  it.each(["PostToolUse", "PostToolUseFailure"] as const)(
    "%s of a mapped tool the pre hook never recorded: not confirmed, nothing sent, the gate fails",
    async (event) => {
      const { p, sent } = port([v("VERIFIED", 1)]);
      const lr = levyrailHooks({ ...base, verifications: p });
      await write(lr, "A", "t1");
      const input = { hook_event_name: event, tool_name: TOOL, tool_input: { title: "B" } };
      const out = await fire(lr.hooks[event][0], { ...input, tool_use_id: "t2" });
      expect(JSON.stringify(out)).toContain("NOT CONFIRMED");
      expect(await fire(lr.hooks[event][0], { ...input, tool_use_id: "t2" })).toEqual({});
      expect(sent).toHaveLength(1);
      await expect(lr.finish()).rejects.toBeInstanceOf(LevyrailGateError);
    },
  );

  it("a mapped tool that ends with no tool_use_id: not confirmed, and the gate fails", async () => {
    const { p, sent } = port([v("VERIFIED", 1)]);
    const lr = levyrailHooks({ ...base, verifications: p });
    await write(lr, "A", "t1");
    const out = await post(lr, "B", "t2", { tool_use_id: undefined });
    expect(JSON.stringify(out)).toContain("NOT CONFIRMED");
    expect(sent).toHaveLength(1);
    await expect(lr.finish()).rejects.toBeInstanceOf(LevyrailGateError);
  });

  it("a verifications factory that starts to throw: a rejection, never a synchronous throw", async () => {
    let made = 0;
    const lr = levyrailHooks({
      ...base,
      apiKey: "lr_test_org_b",
      verifications: () => {
        if ((made += 1) > 1) throw new Error("factory down");
        return port([]).p;
      },
    });
    const threwAtOnce = (f: () => Promise<unknown>) => {
      try {
        f().catch(() => undefined);
        return false;
      } catch {
        return true;
      }
    };
    expect(threwAtOnce(() => pre(lr, "A", "t1"))).toBe(false);
    expect(threwAtOnce(() => lr.finish())).toBe(false);
    await expect(pre(lr, "A", "t1")).rejects.toThrow("factory down");
    await expect(lr.finish()).rejects.toThrow("factory down");
  });
});

describe("one handle, several user turns", () => {
  it("the gate's rounds are the handle's: once spent, a later stop goes through and finish() throws", async () => {
    const bad = v("MISMATCH", 1, "title");
    const { p } = port([bad, bad, bad, bad, bad, bad, bad, bad]);
    const lr = levyrailHooks({ ...base, verifications: p, maxGateRounds: 1 });
    await write(lr, "A", "t1");
    expect(await stop(lr)).toMatchObject({ decision: "block" });
    await write(lr, "B", "t2");
    expect(await stop(lr)).toEqual({});
    await expect(lr.finish()).rejects.toBeInstanceOf(LevyrailGateError);
  });
});
