// ADR-033 §2.3 (28/12/2026): every `429` fails the gate in both modes of `onNoVerdict`, because an
// agent's own requests can cause one. An outage (`5xx`, `408`, no connection) keeps its meaning.
import { describe, expect, it } from "vitest";
import { LevyrailError, LevyrailNetworkError } from "../src/errors.js";
import { Run } from "../src/verify-after/run.js";

const err = (status: number, code: string) =>
  new LevyrailError({ status, code, title: "t", retryable: false } as never);
const verified = {
  verification_id: "3f2c9d1e-5b7a-4c80-9a21-0d4e6f8a1b01",
  state: "done",
  verdict: "VERIFIED",
  code: null,
  failed: null,
};

async function finished(answers: unknown[], onNoVerdict: "open" | "closed", minVerified = 0) {
  let sent = 0;
  const run = new Run({
    port: {
      create: () => {
        sent += 1;
        const x = answers.shift();
        return x instanceof Error ? Promise.reject(x) : Promise.resolve(x);
      },
      get: () => Promise.reject(new Error("no read is due")),
    },
    tools: { create_page: { type: "notion.create_page", expected: () => ({ title: "a" }) } },
    runId: "run-1",
    source: "sdk_ts",
    unmapped: "allow",
    sinceMarginMs: 60_000,
    waitMs: 5_000,
    now: () => Date.parse("2026-12-28T12:00:00.000Z"),
    onNoVerdict,
    minVerified,
  });
  const call = run.before("create_page", { title: "a" });
  if (call === null) throw new Error("mapped");
  await run.after(call, {});
  return { run, first: await run.gate(), sent: () => sent };
}

describe("a 429 and the gate", () => {
  it.each([
    ["rate_limited", "rate_limited"],
    ["quota_exceeded", "quota_exceeded"],
    ["a_code_of_a_proxy", "rate_limited"],
  ])("429 %s fails in both modes", async (code, reason) => {
    for (const mode of ["open", "closed"] as const) {
      const { first } = await finished([err(429, code)], mode);
      expect([first.passed, first.notChecked, first.calls[0]?.reason]).toEqual([false, [], reason]);
    }
  });

  it.each([
    ["500", err(500, "internal")],
    ["503", err(503, "service_unavailable")],
    ["408", err(408, "request_timeout")],
    ["no connection", new LevyrailNetworkError("x" as never)],
  ])("%s is an outage: open lets it through, closed does not", async (_, failure) => {
    expect((await finished([failure], "open")).first).toMatchObject({
      passed: true,
      notChecked: ["create_page"],
    });
    expect((await finished([failure], "closed")).first.passed).toBe(false);
  });

  it("after too many requests the next round checks again; a spent quota is not asked again", async () => {
    const limited = await finished([err(429, "rate_limited"), verified], "open", 1);
    expect(limited.first.passed).toBe(false);
    expect((await limited.run.gate()).passed).toBe(true);
    expect(limited.sent()).toBe(2);
    const spent = await finished([err(429, "quota_exceeded"), verified], "open", 1);
    expect((await spent.run.gate()).passed).toBe(false);
    expect(spent.sent()).toBe(1);
  });

  it("the last answer decides, and a stored verdict stays (open)", async () => {
    const limit = () => err(429, "rate_limited");
    const down = () => err(503, "service_unavailable");
    const missing = { ...verified, verdict: "NOT_FOUND", code: "page_not_found" };
    // `minVerified` 1 keeps the run going, so the call is asked again after an outage too.
    const reasons = async (first: unknown, second: unknown) => {
      const { run } = await finished([first, second], "open", 1);
      const g = await run.gate();
      return [g.calls[0]?.reason ?? g.calls[0]?.state, g.notChecked.length];
    };
    expect(await reasons(limit(), down())).toEqual(["levyrail_unavailable", 1]);
    expect(await reasons(down(), limit())).toEqual(["rate_limited", 0]);
    expect(await reasons(missing, limit())).toEqual(["NOT_FOUND", 0]);
  });
});
