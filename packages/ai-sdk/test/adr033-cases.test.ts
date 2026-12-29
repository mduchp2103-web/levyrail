// The rest of ADR-033 §4 through the wrapping (cases 7, 8, 11, 12, 14, 18, 19), and `wrap` itself:
// what it replaces, what it leaves alone, and what it refuses.
import { LevyrailError, LevyrailGateError, LevyrailNetworkError } from "@levyrail/sdk";
import type { VerificationsPort } from "@levyrail/sdk";
import { experimental_toolCaller, tool } from "ai";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { levyrailTools, type LevyrailTools } from "../src/index.js";
import { NOW, base, handle, id, pageTool, port, v } from "./helpers.js";

const refused = (status: number, code: string) =>
  new LevyrailError({ status, code, retryable: false, attempts: 1 });
const offline = () =>
  new LevyrailNetworkError({ timedOut: false, outcomeUnknown: true, attempts: 3 });

interface Wrapped {
  execute: (input: unknown, options: unknown) => unknown;
  toModelOutput: (args: unknown) => Promise<{ type: string; value: string }>;
}
const wrapPage = (lr: LevyrailTools, t: object = pageTool().t) =>
  (lr.wrap({ create_page: t }) as unknown as { create_page: Wrapped }).create_page;
/** One write as the SDK makes it: `execute`, then `toModelOutput` with the same output. */
async function write(t: Wrapped, title: string, toolCallId: string) {
  const output = await t.execute({ title }, { toolCallId, messages: [] });
  const model = await t.toModelOutput({ toolCallId, input: { title }, output });
  return { output, model };
}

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
  ])("%s: the tool's result comes back, and the gate fails in both modes", async (e, reason) => {
    for (const onNoVerdict of ["closed", "open"] as const) {
      const lr = handle(port([e]).p, { onNoVerdict, minVerified: 0 });
      const { output, model } = await write(wrapPage(lr), "A", "c1");
      expect(output).toEqual({ id: "p1" });
      expect(model.value).toMatch(/^\{"id":"p1"\}\n\n\[levyrail\] NOT CONFIRMED/);
      expect(lr.run.calls[0]?.outcome).toMatchObject({ state: "NOT_CHECKED", reason });
      await expect(lr.finish()).rejects.toBeInstanceOf(LevyrailGateError);
    }
  });

  it.each([
    // A spent quota is in the table above: it fails the gate in both modes (§2.3).
    [offline(), "levyrail_unavailable"],
  ])("%s: closed fails the gate; open lets it through as not checked", async (e, reason) => {
    const at = async (onNoVerdict: "closed" | "open") => {
      const lr = handle(port([e]).p, { onNoVerdict, minVerified: 0 });
      await write(wrapPage(lr), "A", "c1");
      expect(lr.run.calls[0]?.outcome).toMatchObject({ state: "NOT_CHECKED", reason });
      return lr;
    };
    await expect((await at("closed")).finish()).rejects.toBeInstanceOf(LevyrailGateError);
    const g = await (await at("open")).finish();
    expect([g.passed, g.verified, g.notChecked]).toEqual([true, 0, ["create_page"]]);
  });

  it("the same runId in a new handle sends a new key; since is before the write (case 14)", async () => {
    const keys: (string | undefined)[] = [];
    for (const now of [NOW, NOW + 5]) {
      const { p, sent } = port([v("VERIFIED", 1)]);
      const lr = levyrailTools({ ...base, now: () => now, verifications: p }, { runId: "t-1" });
      await write(wrapPage(lr), "A", "c1");
      keys.push(sent[0]?.key);
      expect(Date.parse(String(sent[0]?.body.since))).toBeLessThan(now);
    }
    expect(keys[0]).not.toBe(keys[1]);
  });
});

describe("the gate's evidence (§4 cases 11, 18, 19)", () => {
  it("minVerified 1: a write only through an unmapped tool does not pass", async () => {
    const lr = handle(port([]).p);
    const { t, ran } = pageTool();
    const other = (lr.wrap({ make_page: t }) as unknown as { make_page: Wrapped }).make_page;
    await other.execute({ title: "A" }, { toolCallId: "c1" });
    expect(ran).toHaveLength(1);
    await expect(lr.finish()).rejects.toMatchObject({ result: { verified: 0, calls: [] } });
  });

  it.each(["NOT_FOUND", "MISMATCH", "PENDING", "UNVERIFIABLE"])(
    "a stored %s stays the outcome when the next attempt gets no answer, even under open",
    async (verdict) => {
      for (const e of [offline(), refused(429, "quota_exceeded")]) {
        const { p, sent } = port([v(verdict, 1, "title"), e, e, e]);
        const lr = handle(p, { onNoVerdict: "open" });
        await write(wrapPage(lr), "A", "c1");
        await expect(
          lr.runWithGate(() => Promise.resolve({ responseMessages: [] }), "go"),
        ).rejects.toBeInstanceOf(LevyrailGateError);
        expect(sent.length).toBeGreaterThan(1);
        expect(lr.run.calls[0]?.outcome).toMatchObject({ state: verdict });
      }
    },
  );

  it("two writes that share one verification id, or one write replayed, count once", async () => {
    const shared = handle(port([v("VERIFIED", 1), v("VERIFIED", 1)]).p, { minVerified: 2 });
    const a = wrapPage(shared);
    await write(a, "A", "c1");
    await write(a, "B", "c2");
    await expect(shared.finish()).rejects.toMatchObject({ result: { verified: 1 } });
    const replayed = handle(port([v("VERIFIED", 1), v("VERIFIED", 2)]).p, { minVerified: 2 });
    const b = wrapPage(replayed);
    await write(b, "A", "c1");
    await write(b, "A", "c1");
    await expect(replayed.finish()).rejects.toMatchObject({ result: { verified: 1 } });
  });

  it("a GET that answers about another verification leaves the call READING", async () => {
    const reading = { verification_id: id(1), state: "reading", verdict: null };
    const lr = handle(port([reading], [v("VERIFIED", 2)]).p);
    await write(wrapPage(lr), "A", "c1");
    await expect(lr.finish()).rejects.toMatchObject({ result: { calls: [{ state: "READING" }] } });
  });
});

describe("two tenants, two accounts at once (§4 case 12, rules 2 and 16)", () => {
  it("each run's key, account and ledger stay its own, with the same tools wrapped twice", async () => {
    const accounts = [
      "01900000-0000-7000-8000-0000000000aa",
      "01900000-0000-7000-8000-0000000000bb",
    ];
    const sent = new Map<string, unknown[]>();
    const options = {
      ...base,
      tools: {
        create_page: {
          ...base.tools.create_page,
          account: (c: unknown) => (c as { account: string }).account,
        },
      },
      verifications: (key: string): VerificationsPort => ({
        create: (body) => {
          sent.set(key, [...(sent.get(key) ?? []), body.account]);
          return Promise.resolve(
            key === "lr_test_org_a" ? v("VERIFIED", 1) : v("NOT_FOUND", 2, "page_not_found"),
          );
        },
        get: () => Promise.reject(new Error("no read expected")),
      }),
    };
    const [a, b] = ["lr_test_org_a", "lr_test_org_b"].map((apiKey, n) =>
      levyrailTools(options, { apiKey, context: { account: accounts[n] } }),
    ) as [LevyrailTools, LevyrailTools];
    // one shared tool object, as a host has it at module level
    const { t } = pageTool();
    const [ra, rb] = await Promise.all([
      write(wrapPage(a, t), "A", "c1"),
      write(wrapPage(b, t), "A", "c1"),
    ]);
    expect([...sent].sort()).toEqual([
      ["lr_test_org_a", [accounts[0]]],
      ["lr_test_org_b", [accounts[1]]],
    ]);
    expect(ra.model.value).toContain("VERIFIED");
    expect(rb.model.value).toContain("NOT_FOUND");
    expect((await a.finish()).passed).toBe(true);
    await expect(b.finish()).rejects.toBeInstanceOf(LevyrailGateError);
  });
});

describe("the line belongs to the right call", () => {
  it("a call id used twice: each output its own verdict, and a doubt is never VERIFIED", async () => {
    const lr = handle(port([v("VERIFIED", 1), v("NOT_FOUND", 2, "page_not_found")]).p);
    const t = wrapPage(lr, pageTool((i) => ({ id: i.title })).t);
    const a = await write(t, "A", "c1");
    const b = await write(t, "B", "c1");
    const again = (output: unknown) => t.toModelOutput({ toolCallId: "c1", input: {}, output });
    expect((await again(a.output)).value).toContain("] VERIFIED");
    expect((await again(b.output)).value).toContain("] NOT_FOUND");
    expect((await again({ id: "A" })).value).toContain("] NOT_FOUND");
  });

  it("an earlier run's call sent again has no line, and its result is as the SDK sends it", async () => {
    const t = wrapPage(handle(port([]).p));
    const at = (output: unknown) => t.toModelOutput({ toolCallId: "old", input: {}, output });
    expect(await at({ id: "p1", x: undefined })).toEqual({ type: "json", value: { id: "p1" } });
    expect(await at("ok")).toEqual({ type: "text", value: "ok" });
    await expect(at(1n)).rejects.toThrow(TypeError);
  });

  it("a stream the SDK stops reading keeps no outcome, and the gate fails", async () => {
    const lr = handle(port([v("VERIFIED", 1)]).p, { minVerified: 0 });
    const t = wrapPage(
      lr,
      pageTool(async function* () {
        yield 1;
        await Promise.resolve();
        yield 2;
      }).t,
    );
    for await (const x of t.execute({ title: "A" }, { toolCallId: "c1" }) as AsyncIterable<number>)
      if (x === 1) break;
    await expect(lr.finish()).rejects.toMatchObject({ result: { calls: [{ state: "READING" }] } });
  });
});

describe("wrap", () => {
  const plain = () => tool({ inputSchema: z.object({}), execute: () => "ran" });

  it("changes neither the tools nor their record; an unmapped tool is the same object", () => {
    const lr = handle(port([]).p);
    const tools = { create_page: pageTool().t, search: plain() };
    const before = { ...tools };
    const wrapped = lr.wrap(tools);
    expect(tools).toEqual(before);
    expect(wrapped.search).toBe(tools.search);
    expect(wrapped.create_page).not.toBe(tools.create_page);
    expect(wrapped.create_page.inputSchema).toBe(tools.create_page.inputSchema);
  });

  it("wrapping twice verifies once; a tool of another run is a TypeError", async () => {
    const { p, sent } = port([v("VERIFIED", 1)]);
    const lr = handle(p);
    const once = lr.wrap({ create_page: pageTool().t });
    const twice = lr.wrap(once);
    expect(twice.create_page).toBe(once.create_page);
    await write(twice.create_page as unknown as Wrapped, "A", "c1");
    expect(sent).toHaveLength(1);
    expect(() => handle(port([]).p).wrap(once)).toThrow(/another run/);
  });

  it("a mapped tool this process does not run is a TypeError", () => {
    const lr = handle(port([]).p);
    const client = tool({ inputSchema: z.object({}), outputSchema: z.string() });
    expect(() => lr.wrap({ create_page: client })).toThrow(TypeError);
    const hosted = { ...plain(), type: "provider", isProviderExecuted: true };
    expect(() => lr.wrap({ create_page: hosted })).toThrow(TypeError);
  });

  it("block leaves what has no execute here: client-side and provider-executed tools", () => {
    const lr = handle(port([]).p, { unmapped: "block" });
    const client = tool({ inputSchema: z.object({}), outputSchema: z.string() });
    const hosted = { inputSchema: z.object({}), type: "provider", isProviderExecuted: true };
    const w = lr.wrap({ client, hosted, none: undefined });
    expect([w.client, w.hosted, w.none]).toEqual([client, hosted, undefined]);
  });

  it("keeps a tool's own `this`, a frozen tool, and the SDK's hidden marks", async () => {
    class Page {
      readonly inputSchema = z.object({ title: z.string() });
      #ran = 0;
      execute() {
        this.#ran += 1;
        return { id: `p${String(this.#ran)}` };
      }
      toModelOutput() {
        return { type: "text", value: `ran ${String(this.#ran)}` };
      }
    }
    const lr = handle(port([v("VERIFIED", 1)]).p);
    const { output, model } = await write(wrapPage(lr, Object.freeze(new Page())), "A", "c1");
    expect(output).toEqual({ id: "p1" });
    expect(model.value).toMatch(/^ran 1\n\n\[levyrail\] VERIFIED/);
    const definition = { type: "provider", prepareProviderOptions: () => ({}) } as const;
    const marked = experimental_toolCaller(plain(), definition);
    const w = handle(port([]).p, { unmapped: "block" }).wrap({ marked });
    expect(w.marked).not.toBe(marked);
    expect(w.marked.experimental_toolCaller).toBe(definition);
  });

  it("a tool named __proto__ stays a tool, and is refused under block", () => {
    const lr = handle(port([]).p, { unmapped: "block" });
    const w = lr.wrap(JSON.parse('{"__proto__":{}}') as Record<string, unknown>);
    expect(Object.keys(w)).toEqual(["__proto__"]);
  });
});

describe("the options", () => {
  it("are read once: unmapped changed to allow before wrap still refuses", () => {
    const options = { ...base, verifications: port([]).p, unmapped: "block" as "block" | "allow" };
    const lr = levyrailTools(options);
    options.unmapped = "allow";
    const { t, ran } = pageTool();
    const w = lr.wrap({ send_email: t }) as unknown as { send_email: Wrapped };
    expect(() => w.send_email.execute({}, { toolCallId: "c1" })).toThrow(/blocked/);
    expect(ran).toHaveLength(0);
  });

  it("refuses another source and an unknown run option; takes a given runId", () => {
    const o = { ...base, verifications: port([]).p };
    expect(() => levyrailTools({ ...o, source: "langchain" })).toThrow(TypeError);
    expect(() => levyrailTools(o, { runid: "x" } as never)).toThrow(TypeError);
    expect(levyrailTools(o, { runId: "my-run" }).run.runId).toBe("my-run");
  });

  it("with no call id the action_id is a fresh UUID", async () => {
    const { p, sent } = port([v("VERIFIED", 1)]);
    await wrapPage(handle(p)).execute({ title: "A" }, undefined);
    expect((sent[0]?.body.external as { action_id: string }).action_id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });
});
