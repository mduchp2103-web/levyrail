// ADR-033 §2.4: the completion gate. It passes on VERIFIED reads only (rule 6), reads READING calls
// once, verifies a non-verified call once more per round with a new key, never runs a tool again
// (rule 5), and ends a required run with LevyrailGateError after its rounds.
import { describe, expect, it } from "vitest";
import { LevyrailError, LevyrailNetworkError } from "../src/errors.js";
import { LevyrailGateError } from "../src/verify-after/gate.js";
import {
  Run,
  type MappedTool,
  type RunOptions,
  type VerificationsPort,
} from "../src/verify-after/run.js";

const NOW = Date.parse("2026-12-23T12:00:00.000Z");
const id = (n: number) => `3f2c9d1e-5b7a-4c80-9a21-0d4e6f8a1b${String(n).padStart(2, "0")}`;
const page: MappedTool = {
  type: "notion.create_page",
  expected: (args) => ({ title: (args as { title: string }).title }),
  objectId: (_a, result) => (result as { id: string }).id,
};
const v = (verdict: string, n: number, code: string | null = null) => ({
  verification_id: id(n),
  state: "done",
  verdict,
  code,
  failed: verdict === "MISMATCH" ? code : null,
});

function port(creates: unknown[], gets: unknown[] = []) {
  const sent: { body: Record<string, unknown>; key: string }[] = [];
  const read: string[] = [];
  const answer = (x: unknown) => (x instanceof Error ? Promise.reject(x) : Promise.resolve(x));
  const p: VerificationsPort = {
    create: (body, { idempotencyKey }) => {
      sent.push({ body: structuredClone(body), key: idempotencyKey });
      return answer(creates.shift());
    },
    get: (vid) => {
      read.push(vid);
      return answer(gets.shift());
    },
  };
  return { p, sent, read };
}
const run = (p: VerificationsPort, o: Partial<RunOptions> = {}) =>
  new Run({
    port: p,
    tools: { create_page: page },
    runId: "run-1",
    source: "sdk_ts",
    unmapped: "allow",
    sinceMarginMs: 60_000,
    waitMs: 5_000,
    now: () => NOW,
    ...o,
  });
async function write(r: Run, title: string, objectId = "p1") {
  const c = r.before("create_page", { title });
  if (c === null) throw new Error("mapped");
  await r.after(c, { id: objectId });
  return c;
}

describe("the gate passes on VERIFIED only", () => {
  it("passes when every call is VERIFIED, and returns the ids", async () => {
    const { p } = port([v("VERIFIED", 1), v("VERIFIED", 2)]);
    const r = run(p);
    await write(r, "a");
    await write(r, "b");
    const g = await r.gate();
    expect([g.passed, g.verified, g.verificationIds]).toEqual([true, 2, [id(1), id(2)]]);
    expect(g.message).toBe("");
    expect(r.gateResult).toBe(g);
  });

  it("does not pass with one call not VERIFIED, and says so in the fixed sentence", async () => {
    const { p } = port([v("VERIFIED", 1), v("NOT_FOUND", 2, "page_not_found")]);
    const r = run(p);
    await write(r, "a");
    await write(r, "b");
    const g = await r.gate();
    expect(g.passed).toBe(false);
    expect(g.messages).toEqual([
      "`create_page`: the outcome is not confirmed. Do not call `create_page` again for this. Report it as not confirmed.",
    ]);
    expect(g.mustContinue).toBe(true);
  });

  it("a run with no mapped call passes only when minVerified is 0", async () => {
    const { p } = port([]);
    expect((await run(p).gate()).passed).toBe(false);
    expect((await run(p).gate()).message).toContain("needs 1 verified write(s) and has 0");
    const zero = await run(p, { minVerified: 0 }).gate();
    expect([zero.passed, zero.verified]).toEqual([true, 0]);
  });
});

describe("READING, later attempts and supersession", () => {
  it("reads a READING call once at the gate and takes its verdict", async () => {
    const { p, read } = port(
      [{ verification_id: id(1), verdict: null, state: "reading" }],
      [v("VERIFIED", 1)],
    );
    const r = run(p);
    await write(r, "a");
    expect((await r.gate()).passed).toBe(true);
    expect(read).toEqual([id(1)]);
  });

  it("verifies a MISMATCH once more in the next round with a new key and the same body; a corrected object passes", async () => {
    const { p, sent } = port([v("MISMATCH", 1, "title"), v("VERIFIED", 2)]);
    const r = run(p);
    const c = await write(r, "a");
    const first = await r.gate();
    expect(first.messages[0]).toBe(
      "`create_page` wrote something that differs at the source (`title`). Correct it with an update tool, or report it as not done.",
    );
    const second = await r.gate();
    expect(second.passed).toBe(true);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.key).not.toBe(sent[0]?.key);
    expect(sent[1]?.body).toEqual(sent[0]?.body);
    expect([c.attempt, c.history.map((o) => o.state)]).toEqual([2, ["MISMATCH"]]);
  });

  it("moves since one second back after same_second_as_token", async () => {
    const { p, sent } = port([v("UNVERIFIABLE", 1, "same_second_as_token"), v("VERIFIED", 2)]);
    const r = run(p);
    await write(r, "a");
    await r.gate();
    await r.gate();
    expect([sent[0]?.body.since, sent[1]?.body.since]).toEqual([
      "2026-12-23T11:59:00.000Z",
      "2026-12-23T11:58:59.000Z",
    ]);
  });

  it("never sends again for a refusal, a failed tool or a map error (nothing new to read)", async () => {
    const refused = new LevyrailError({ status: 422, code: "invalid_since", title: "t" } as never);
    const { p, sent } = port([refused]);
    const r = run(p, { maxGateRounds: 3 });
    await write(r, "a");
    const failed = r.before("create_page", { title: "b" });
    if (failed === null) throw new Error("mapped");
    r.toolFailed(failed);
    await r.gate();
    await r.gate();
    expect(sent).toHaveLength(1);
  });
});

describe("required, report, off and onNoVerdict", () => {
  it("required: continues for maxGateRounds, then is exhausted", async () => {
    const nf = () => v("NOT_FOUND", 1, "page_not_found");
    const { p } = port([nf(), nf(), nf()]);
    const r = run(p, { maxGateRounds: 2 });
    await write(r, "a");
    const rounds = [await r.gate(), await r.gate(), await r.gate()];
    expect(rounds.map((g) => [g.mustContinue, g.exhausted])).toEqual([
      [true, false],
      [true, false],
      [false, true],
    ]);
  });

  it("finish(): a streamed required run that does not pass throws LevyrailGateError, naming states only", async () => {
    const { p } = port([v("NOT_FOUND", 1, "page_not_found")]);
    const r = run(p);
    await write(r, "secret title");
    const e = await r.finish().catch((x: unknown) => x);
    expect(e).toBeInstanceOf(LevyrailGateError);
    expect((e as Error).message).toBe("the gate did not pass (0 verified): create_page: NOT_FOUND");
    expect((e as Error).message).not.toContain("secret");
  });

  it("report: never continues and never throws; the result stays on the handle", async () => {
    const { p } = port([v("NOT_FOUND", 1, "page_not_found")]);
    const r = run(p, { gate: "report" });
    await write(r, "a");
    const g = await r.finish();
    expect([g.passed, g.mustContinue, g.exhausted, r.gateResult === g]).toEqual([
      false,
      false,
      false,
      true,
    ]);
  });

  it("off: passes without reading anything", async () => {
    const { p, read } = port([{ verification_id: id(1), verdict: null, state: "reading" }]);
    const r = run(p, { gate: "off" });
    await write(r, "a");
    expect((await r.gate()).passed).toBe(true);
    expect(read).toHaveLength(0);
  });

  it("open lets an outage through, listed; closed does not; a refusal fails in both", async () => {
    const outage = () => new LevyrailNetworkError("x" as never);
    const open = run(port([v("VERIFIED", 1), outage(), outage()]).p, { onNoVerdict: "open" });
    await write(open, "a");
    await write(open, "b");
    const g = await open.gate();
    expect([g.passed, g.notChecked]).toEqual([true, ["create_page"]]);
    const closed = run(port([v("VERIFIED", 1), outage()]).p);
    await write(closed, "a");
    await write(closed, "b");
    expect((await closed.gate()).passed).toBe(false);
    const refused = new LevyrailError({ status: 422, code: "invalid_since", title: "t" } as never);
    const r = run(port([v("VERIFIED", 1), refused]).p, { onNoVerdict: "open" });
    await write(r, "a");
    await write(r, "b");
    expect((await r.gate()).passed).toBe(false);
  });

  it("two gates at once run one after the other, never sending twice for one round", async () => {
    const { p, sent } = port([v("MISMATCH", 1, "title"), v("VERIFIED", 2)]);
    const r = run(p);
    await write(r, "a");
    await r.gate();
    const [x, y] = await Promise.all([r.gate(), r.gate()]);
    expect(sent).toHaveLength(2);
    expect([x.passed, y.passed]).toEqual([true, true]);
  });
});

describe("evidence (ADR-033 §2.4, tests 18 and 19)", () => {
  const outage = () => new LevyrailNetworkError("x" as never);

  it.each([
    ["NOT_FOUND", "page_not_found"],
    ["MISMATCH", "title"],
    ["UNVERIFIABLE", "object_older_than_token"],
  ])(
    "a failed reattempt does not turn a stored %s into a pass when open",
    async (verdict, code) => {
      const { p } = port([v(verdict, 1, code), outage(), outage(), outage()]);
      const r = run(p, { onNoVerdict: "open" });
      const c = await write(r, "a");
      await r.gate();
      const g = await r.gate();
      expect(g.passed).toBe(false);
      expect(c.outcome?.state).toBe(verdict);
      expect(c.history.at(-1)?.state).toBe("NOT_CHECKED");
    },
  );

  it("the same write twice counts once toward minVerified", async () => {
    const { p } = port([v("VERIFIED", 1), v("VERIFIED", 2)]);
    const r = run(p, { minVerified: 2 });
    for (let i = 0; i < 2; i++) {
      const c = r.before("create_page", { title: "a" }, { callId: "call-1" });
      if (c === null) throw new Error("mapped");
      await r.after(c, { id: "p1" });
    }
    const g = await r.gate();
    expect([g.passed, g.verified]).toEqual([false, 1]);
  });

  it("two calls with one verification id count once", async () => {
    const { p } = port([v("VERIFIED", 1), v("VERIFIED", 1)]);
    const r = run(p, { minVerified: 2 });
    await write(r, "a");
    await write(r, "b");
    expect((await r.gate()).verified).toBe(1);
  });

  it("two different writes behind a reused call id both count", async () => {
    const { p } = port([v("VERIFIED", 1), v("VERIFIED", 2)]);
    const r = run(p, { minVerified: 2 });
    for (const title of ["a", "b"]) {
      const c = r.before("create_page", { title }, { callId: "call-1" });
      if (c === null) throw new Error("mapped");
      await r.after(c, { id: "p1" });
    }
    expect((await r.gate()).passed).toBe(true);
  });

  it("ignores a GET answer about another verification", async () => {
    const { p } = port(
      [{ verification_id: id(1), verdict: null, state: "reading" }],
      [v("VERIFIED", 9)],
    );
    const r = run(p);
    await write(r, "a");
    expect((await r.gate()).passed).toBe(false);
  });
});
