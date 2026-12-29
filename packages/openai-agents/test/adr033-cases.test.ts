// The rest of ADR-033 §4 through the wrapping (cases 7, 8, 17, 18, 19; case 11 is in
// agents.test.ts), and the review's case: the options are read once.
import { LevyrailError, LevyrailGateError, LevyrailNetworkError } from "@levyrail/sdk";
import type { VerificationsPort } from "@levyrail/sdk";
import { describe, expect, it } from "vitest";
import { levyrailAgents, type FunctionToolLike } from "../src/index.js";

const NOW = Date.parse("2026-12-24T12:00:00.000Z");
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

function port(creates: unknown[], gets: unknown[] = []) {
  const sent: { key: string }[] = [];
  const next = (list: unknown[]) => {
    const x = list.shift();
    return x instanceof Error ? Promise.reject(x) : Promise.resolve(x);
  };
  const p: VerificationsPort = {
    create: (_body, { idempotencyKey }) => {
      sent.push({ key: idempotencyKey });
      return next(creates);
    },
    get: () => next(gets),
  };
  return { p, sent };
}
const base = {
  tools: {
    create_page: {
      type: "notion.create_page",
      expected: (args: unknown) => ({ title: (args as { title: string }).title }),
      objectId: (_a: unknown, result: unknown) => (result as { id: string }).id,
    },
  },
  now: () => NOW,
};
type Levyrail = ReturnType<typeof levyrailAgents>;
/** One mapped write; returns what the model gets and how often the tool ran. */
async function write(lr: Levyrail, title: string, callId: string) {
  let ran = 0;
  const execute = lr.execute("create_page", () => {
    ran += 1;
    return { id: "p1" };
  });
  const out = await execute({ title }, undefined, { toolCall: { callId } });
  return { out, ran };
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
      const { p } = port([e]);
      const lr = levyrailAgents({ ...base, verifications: p, onNoVerdict, minVerified: 0 });
      const { out, ran } = await write(lr, "A", "c1");
      expect(ran).toBe(1);
      expect(out).toMatch(/^\{"id":"p1"\}\n\n\[levyrail\] NOT CONFIRMED/);
      expect(lr.run.calls[0]?.outcome).toMatchObject({ state: "NOT_CHECKED", reason });
      await expect(lr.finish()).rejects.toBeInstanceOf(LevyrailGateError);
    }
  });

  it.each([
    // A spent quota is in the table above: it fails the gate in both modes (§2.3).
    [offline(), "levyrail_unavailable"],
  ])("%s: closed fails the gate; open lets it through as not checked", async (e, reason) => {
    const at = async (onNoVerdict: "closed" | "open") => {
      const { p } = port([e]);
      const lr = levyrailAgents({ ...base, verifications: p, onNoVerdict, minVerified: 0 });
      expect((await write(lr, "A", "c1")).ran).toBe(1);
      expect(lr.run.calls[0]?.outcome).toMatchObject({ state: "NOT_CHECKED", reason });
      return lr;
    };
    await expect((await at("closed")).finish()).rejects.toBeInstanceOf(LevyrailGateError);
    const g = await (await at("open")).finish();
    expect([g.passed, g.verified, g.notChecked]).toEqual([true, 0, ["create_page"]]);
  });

  it("the same runId in a new handle sends a new key", async () => {
    const keys: (string | undefined)[] = [];
    for (const now of [NOW, NOW + 5]) {
      const { p, sent } = port([v("VERIFIED", 1)]);
      const lr = levyrailAgents(
        { ...base, now: () => now, verifications: p },
        { runId: "thread-1" },
      );
      await write(lr, "A", "c1");
      keys.push(sent[0]?.key);
    }
    expect(keys[0]).not.toBe(keys[1]);
  });
});

describe("the gate's evidence (§4 cases 17, 18, 19)", () => {
  it("streamed (case 17): finish() has no round to give, so a failing gate throws at once", async () => {
    const { p, sent } = port([v("NOT_FOUND", 1, "page_not_found")]);
    const lr = levyrailAgents({ ...base, verifications: p });
    await write(lr, "A", "c1");
    await expect(lr.finish()).rejects.toBeInstanceOf(LevyrailGateError);
    expect(sent).toHaveLength(1);
  });

  it.each(["NOT_FOUND", "MISMATCH", "PENDING", "UNVERIFIABLE"])(
    "a stored %s stays the outcome when the next attempt gets no answer, even under open",
    async (verdict) => {
      for (const e of [offline(), refused(429, "quota_exceeded")]) {
        const { p, sent } = port([v(verdict, 1, "title"), e, e, e]);
        const lr = levyrailAgents({ ...base, verifications: p, onNoVerdict: "open" });
        await write(lr, "A", "c1");
        await expect(
          lr.runWithGate(() => Promise.resolve({ history: [] }), "go"),
        ).rejects.toBeInstanceOf(LevyrailGateError);
        expect(sent.length).toBeGreaterThan(1);
        expect(lr.run.calls[0]?.outcome).toMatchObject({ state: verdict });
      }
    },
  );

  it("two writes that share one verification id, or one write replayed, count once", async () => {
    const shared = port([v("VERIFIED", 1), v("VERIFIED", 1)]).p;
    const a = levyrailAgents({ ...base, verifications: shared, minVerified: 2 });
    await write(a, "A", "c1");
    await write(a, "B", "c2");
    await expect(a.finish()).rejects.toMatchObject({ result: { verified: 1 } });
    const replayed = port([v("VERIFIED", 1), v("VERIFIED", 2)]).p;
    const b = levyrailAgents({ ...base, verifications: replayed, minVerified: 2 });
    await write(b, "A", "c1");
    await write(b, "A", "c1");
    await expect(b.finish()).rejects.toMatchObject({ result: { verified: 1 } });
  });

  it("a GET that answers about another verification leaves the call READING", async () => {
    const reading = { verification_id: id(1), state: "reading", verdict: null };
    const lr = levyrailAgents({
      ...base,
      verifications: port([reading], [v("VERIFIED", 2)]).p,
    });
    await write(lr, "A", "c1");
    await expect(lr.finish()).rejects.toMatchObject({
      result: { calls: [{ state: "READING" }] },
    });
  });
});

describe("two tenants, two accounts at once (§4 case 12, rule 16)", () => {
  it("each run's key and context account go only to its own port", async () => {
    const accounts = [
      "01900000-0000-7000-8000-0000000000aa",
      "01900000-0000-7000-8000-0000000000bb",
    ];
    const bodies = new Map<string, unknown[]>();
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
          bodies.set(key, [...(bodies.get(key) ?? []), body.account]);
          return Promise.resolve(v("VERIFIED", 1));
        },
        get: () => Promise.reject(new Error("no read expected")),
      }),
    };
    const [a, b] = ["lr_test_org_a", "lr_test_org_b"].map((apiKey, n) =>
      levyrailAgents(options, { apiKey, context: { account: accounts[n] } }),
    ) as [Levyrail, Levyrail];
    await Promise.all([write(a, "A", "c1"), write(b, "A", "c1")]);
    expect([...bodies].sort()).toEqual([
      ["lr_test_org_a", [accounts[0]]],
      ["lr_test_org_b", [accounts[1]]],
    ]);
  });
});

describe("the options are read once, when the handle is made", () => {
  it("unmapped changed to allow before wrap still refuses the unmapped tool", async () => {
    const options = { ...base, verifications: port([]).p, unmapped: "block" as "block" | "allow" };
    const lr = levyrailAgents(options);
    options.unmapped = "allow";
    let ran = 0;
    const raw: FunctionToolLike = {
      type: "function",
      name: "send_email",
      invoke: () => {
        ran += 1;
        return Promise.resolve("sent");
      },
    };
    const [t] = lr.wrap([raw]);
    expect(await t?.invoke({} as never, "{}")).toMatch(/blocked/);
    expect(ran).toBe(0);
  });
});
