// ADR-033 §2.4, rule 6: the gate counts a verdict only when the answer can be about the write it was
// asked for. A field the answer carries (its `type`, its `external.action_id`) must be the one that
// was sent, and a verdict comes from a finished record only. A field it leaves out is not held
// against it. The same rule as the Python core.
import { describe, expect, it } from "vitest";
import { Run, type VerificationsPort, outcomeOf } from "../src/verify-after/run.js";

const id = (n: number) => `3f2c9d1e-5b7a-4c80-9a21-0d4e6f8a1b0${String(n)}`;
const TYPE = "notion.create_page";
const verified = (n: number, extra: object = {}) => ({
  verification_id: id(n),
  state: "done",
  verdict: "VERIFIED",
  code: null,
  failed: null,
  ...extra,
});
/** A run over a server that answers `create` and `get` with what the test makes of the request. */
const run = (
  create: (body: Record<string, unknown>) => unknown,
  get: (vid: string) => unknown = () => null,
) => {
  const port: VerificationsPort = {
    create: (body) => Promise.resolve(create(body)),
    get: (vid) => Promise.resolve(get(vid)),
  };
  return new Run({
    port,
    tools: { create_page: { type: TYPE, expected: (args) => args as { title: string } } },
    runId: "run-1",
    source: "sdk_ts",
    unmapped: "allow",
    sinceMarginMs: 60_000,
    waitMs: 5_000,
    now: () => Date.parse("2026-12-28T12:00:00.000Z"),
  });
};
async function write(r: Run, title: string) {
  const call = r.before("create_page", { title });
  if (call === null) throw new Error("mapped");
  await r.after(call, {});
  return call;
}
const OTHER: [string, object][] = [
  ["another type", { type: "stripe.refund" }],
  ["no type", { type: null }],
  ["another call", { external: { source: "sdk_ts", action_id: "another-call" } }],
  ["an external that is no object", { external: "another-call" }],
  ["an external that is a list", { external: [] }],
  ["a record still being read", { state: "reading" }],
  ["a record of an unknown state", { state: "queued" }],
];

describe("an answer about something else", () => {
  it.each(OTHER)("%s: no verdict, and the gate stays shut", async (_name, extra) => {
    const r = run(() => verified(1, extra));
    const call = await write(r, "Launch notes");
    expect(call.outcome).toMatchObject({ state: "NOT_CHECKED", code: "invalid_response" });
    const g = await r.gate();
    expect([g.passed, g.verified]).toEqual([false, 0]);
    expect(r.line(call)).not.toContain("VERIFIED notion");
  });

  it.each(OTHER.slice(0, 5))(
    "%s, given to the later read: the call stays unread",
    async (_n, x) => {
      const r = run(
        () => ({ verification_id: id(1), state: "reading", verdict: null }),
        () => verified(1, x),
      );
      const call = await write(r, "Launch notes");
      const g = await r.gate();
      expect(call.outcome?.state).toBe("READING");
      expect([g.passed, g.verified]).toEqual([false, 0]);
    },
  );

  it("one write's answer, given again for a second write with a new id, counts once", async () => {
    let first: unknown;
    let n = 0;
    const r = run((body) => verified(++n, { type: TYPE, external: (first ??= body.external) }));
    await write(r, "a");
    await write(r, "b");
    const g = await r.gate();
    expect([g.passed, g.verified, g.verificationIds]).toEqual([false, 1, [id(1)]]);
  });
});

describe("an answer about this write", () => {
  it("counts with the type and the call id that were sent, also from the later read", async () => {
    let sent: unknown;
    let n = 0;
    const r = run(
      (body) => {
        sent = body.external;
        return ++n === 1
          ? verified(1, { type: TYPE, external: sent })
          : { verification_id: id(2), type: TYPE, external: sent, state: "reading", verdict: null };
      },
      () => verified(2, { type: TYPE, external: sent }),
    );
    await write(r, "a");
    await write(r, "b");
    const g = await r.gate();
    expect([g.passed, g.verificationIds]).toEqual([true, [id(1), id(2)]]);
  });

  it("counts when it leaves the fields out", () => {
    const asked = { type: TYPE, callId: "c1" };
    for (const extra of [{}, { external: null }, { external: { source: "x" } }, { state: null }])
      expect(outcomeOf(verified(1, extra), asked).state, JSON.stringify(extra)).toBe("VERIFIED");
  });
});
