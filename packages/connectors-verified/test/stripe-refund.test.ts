// docs/debut/f1-connectors-spec.md §2, §2a, §4a, §8.1–8.2: `stripe.refund`. Pure: the adapter never
// calls Stripe; the worker's read port does, and `judgeStripeRefund` decides what that read proves.
import {
  AdapterPayloadError,
  SnapshotError,
  actionSnapshot,
  canonicalPayload,
  createRegistry,
} from "@levyrail/actions-core";
import { describe, expect, it } from "vitest";
import {
  CONNECTOR_READ_PORT,
  STRIPE_REFUND_ERROR_CODES,
  judgeStripeRefund,
  stripeRefundAdapter as adapter,
} from "../src/index.js";
import { type FakeRefund, fakeStripe } from "./support/fake-stripe.js";

const ok = {
  payment_intent: "pi_3Abc",
  amount: { amount_micros: "50000000", currency: "USD" },
  reason: "requested_by_customer",
};
const never = (): never => {
  throw new Error("expected a value");
};
/** Drops keys (canonical payloads hold no `undefined`). */
const omit = (o: Record<string, unknown>, ...keys: string[]) =>
  Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));
const prepare = (payload: unknown) => adapter.prepare(canonicalPayload(payload));
const refused = (payload: unknown): string => {
  try {
    prepare(payload);
  } catch (e) {
    if (e instanceof AdapterPayloadError) return `${e.code} ${e.path}`;
    throw e;
  }
  throw new Error("expected a refusal, but the payload was accepted");
};

describe("stripe.refund prepare", () => {
  it("accepts a payment_intent or a charge and names schema, target and host", () => {
    expect(prepare(ok)).toEqual({
      payload_schema: "levyrail.stripe_refund.v1",
      payload: ok,
      target: { host: "api.stripe.com", url: "https://api.stripe.com/v1/refunds" },
    });
    const withCharge = { ...omit(ok, "payment_intent"), charge: "ch_3Abc" };
    expect(prepare(withCharge).payload).toMatchObject({ charge: "ch_3Abc" });
    const acct = "11111111-1111-4111-8111-111111111111";
    expect(prepare({ ...ok, account: acct }).payload).toMatchObject({ account: acct });
  });

  it("refuses with a code of the closed list, at the path", () => {
    expect(refused({ ...ok, extra: 1 })).toBe("unknown_field $.extra");
    expect(refused({ ...ok, amount: { ...ok.amount, fee: "1" } })).toBe(
      "unknown_field $.amount.fee",
    );
    expect(refused({ amount: ok.amount, reason: ok.reason })).toBe("invalid_payment $");
    expect(refused({ ...ok, charge: "ch_3Abc" })).toBe("invalid_payment $");
    expect(refused({ ...ok, payment_intent: "ch_3Abc" })).toBe("invalid_payment $.payment_intent");
    expect(refused({ ...ok, payment_intent: "pi_" })).toBe("invalid_payment $.payment_intent");
    expect(refused({ ...ok, payment_intent: "pi_a b" })).toBe("invalid_payment $.payment_intent");
    expect(refused(omit(ok, "amount"))).toBe("missing_field $.amount");
    expect(refused(omit(ok, "reason"))).toBe("missing_field $.reason");
    expect(refused({ ...ok, reason: "because" })).toBe("invalid_reason $.reason");
    expect(refused({ ...ok, account: "acct_1" })).toBe("invalid_account $.account");
  });

  it("money: a positive whole minor unit of a known currency, never rounded", () => {
    for (const bad of ["0", "-1", "1.5", "01", "abc", "", "5e7"])
      expect(refused({ ...ok, amount: { amount_micros: bad, currency: "USD" } })).toBe(
        "invalid_amount $.amount.amount_micros",
      );
    // 12.345678 USD is not a whole cent.
    expect(refused({ ...ok, amount: { amount_micros: "12345678", currency: "USD" } })).toBe(
      "invalid_amount $.amount.amount_micros",
    );
    // A number is never accepted for money (rule 1).
    expect(refused({ ...ok, amount: { amount_micros: 50000000, currency: "USD" } })).toBe(
      "invalid_amount $.amount.amount_micros",
    );
    expect(refused({ ...ok, amount: { amount_micros: "1000000", currency: "XXX" } })).toBe(
      "invalid_currency $.amount.currency",
    );
    expect(refused({ ...ok, amount: { amount_micros: "1000000", currency: "usd" } })).toBe(
      "invalid_currency $.amount.currency",
    );
    // Zero-decimal currency: 1 JPY is one minor unit, half a yen is not.
    expect(prepare({ ...ok, amount: { amount_micros: "1000000", currency: "JPY" } })).toBeDefined();
    expect(refused({ ...ok, amount: { amount_micros: "1500000", currency: "JPY" } })).toBe(
      "invalid_amount $.amount.amount_micros",
    );
  });

  it("every code it can raise is in the published closed list", () => {
    expect([...STRIPE_REFUND_ERROR_CODES].sort()).toEqual(
      [
        "invalid_account",
        "invalid_amount",
        "invalid_currency",
        "invalid_payment",
        "invalid_reason",
        "missing_field",
        "unknown_field",
      ].sort(),
    );
  });
});

describe("stripe.refund estimate (spec §2a: a refund is not Levyrail's cost)", () => {
  const p = () => prepare(ok);
  const known = (amount_micros: string, currency = "USD") =>
    ({ state: "known", amount_micros, currency, basis: "customer_estimate" }) as const;

  it("takes the agent's declared cost of the call and it must be 0", () => {
    expect(adapter.estimate(p(), known("0"))).toEqual(known("0"));
    // The refund amount is never the hold: declaring it is refused, not silently changed.
    expect(() => adapter.estimate(p(), known("50000000"))).toThrow(SnapshotError);
    try {
      adapter.estimate(p(), known("50000000"));
    } catch (e) {
      expect((e as SnapshotError).code).toBe("invalid_estimate");
    }
  });

  it("a delegated action still needs a known estimate", () => {
    for (const declared of [null, { state: "not_applicable", note: "n" } as const]) {
      try {
        adapter.estimate(p(), declared);
        throw new Error("expected estimate_required");
      } catch (e) {
        expect((e as SnapshotError).code).toBe("estimate_required");
      }
    }
  });
});

const snap = (payload: unknown = ok) => {
  const p = prepare(payload);
  return actionSnapshot({
    action_type: "stripe.refund",
    execution_mode: "delegated",
    org_id: "org-a",
    agent_id: "agent-a",
    payload_schema: p.payload_schema,
    payload: p.payload,
    target: p.target,
    estimate: { state: "known", amount_micros: "0", currency: "USD", basis: "customer_estimate" },
    expires_at: "2026-12-06T00:00:00Z",
  }).snapshot;
};
const T0 = "2026-12-05T10:00:00.000Z";
const t0s = Date.parse(T0) / 1000;
const REFUND: FakeRefund = {
  id: "re_1",
  payment_intent: "pi_3Abc",
  amount: "5000",
  currency: "usd",
  status: "succeeded",
  created: t0s + 30,
};

describe("stripe.refund verification plan and registry", () => {
  it("the plan names the read of this payment with the amount in minor units", () => {
    expect(adapter.verification_plan(snap())).toEqual([
      {
        check: "connector_read",
        params: {
          provider: "stripe",
          payment: { kind: "payment_intent", id: "pi_3Abc" },
          amount_minor: "5000",
          currency: "USD",
        },
      },
    ]);
    expect(
      adapter.verification_plan(snap({ ...omit(ok, "payment_intent"), charge: "ch_9" }))[0]?.params,
    ).toMatchObject({
      payment: { kind: "charge", id: "ch_9" },
    });
  });

  it("another schema has no plan; the adapter is a valid delegated-only registration", () => {
    expect(adapter.verification_plan({ ...snap(), payload_schema: "levyrail.custom.v1" })).toEqual(
      [],
    );
    const reg = createRegistry([adapter]);
    expect(reg.resolve("stripe.refund", "delegated")).toBe(adapter);
    expect(reg.resolve("stripe.refund", "managed")).toEqual({
      refused: "execution_mode_not_allowed",
    });
    expect(adapter.capabilities).toEqual({
      execute: false,
      observe: true,
      verify: true,
      report_cost: false,
    });
  });
});

describe("what a read proves (spec §4a)", () => {
  const plan = () => (adapter.verification_plan(snap())[0] ?? never()).params;
  const read = async (
    f: ReturnType<typeof fakeStripe>,
    reported: string | null = "re_1",
    issued = T0,
  ) =>
    judgeStripeRefund(
      plan(),
      await f.port({ token_issued_at: issued, reported_object_id: reported })({
        provider: "stripe",
        operation: "refunds_for_payment",
        params: plan() as never,
        action_id: "a1",
      }),
    );

  it("an unreadable token time is unknown / invalid_plan, never a pass (hard rule 6, C4 on #1034)", async () => {
    for (const issued of ["not-a-time", "", "2026-13-45T99:99:99Z"]) {
      const r = await read(fakeStripe([REFUND]), "re_1", issued);
      expect(r.result).toBe("unknown");
      expect(r.evidence).toMatchObject({ verdict: "unknown", error: "invalid_plan" });
    }
  });

  it("a refund whose created_at is unreadable is unknown, never a pass (hard rule 6, #1038)", async () => {
    // the fake stamps a valid time, so the port's answer is changed after the read
    const badRead = async (reported: string | null, bad: string) => {
      const got = await fakeStripe([REFUND]).port({
        token_issued_at: T0,
        reported_object_id: reported,
      })({
        provider: "stripe",
        operation: "refunds_for_payment",
        params: plan() as never,
        action_id: "a1",
      });
      if (got.result !== "ok") throw new Error("the fake read");
      return judgeStripeRefund(plan(), {
        ...got,
        objects: got.objects.map((o) => ({ ...o, created_at: bad })),
      });
    };
    for (const bad of ["not-a-time", "", "2026-13-45T99:99:99Z"]) {
      const named = await badRead("re_1", bad);
      expect(named.result).toBe("unknown");
      expect(named.evidence).toMatchObject({ verdict: "unknown", error: "malformed" });
      expect((await badRead(null, bad)).result).toBe("unknown");
    }
  });

  it("a created_at that is not a string is unknown, and never stored as a time (#1053)", async () => {
    const got = await fakeStripe([REFUND]).port({ token_issued_at: T0, reported_object_id: null })({
      provider: "stripe",
      operation: "refunds_for_payment",
      params: plan() as never,
      action_id: "a1",
    });
    if (got.result !== "ok") throw new Error("the fake read");
    // what Date.parse would coerce into a time after the token
    for (const bad of [["2026-12-09T12:05:00.000Z"], 2027, Date.parse("2027-01-01T00:00:00Z")]) {
      for (const reported of ["re_1", null]) {
        const r = judgeStripeRefund(plan(), {
          ...got,
          context: { ...got.context, reported_object_id: reported },
          objects: got.objects.map((o) => ({ ...o, created_at: bad as never })),
        });
        expect(r.result, JSON.stringify([bad, reported])).toBe("unknown");
        expect(r.evidence.created_at).toBeNull();
      }
    }
  });

  it("passes for the refund the agent named: right payment, amount, currency, made after the token", async () => {
    const f = fakeStripe([REFUND]);
    const r = await read(f);
    expect(r.result).toBe("pass");
    expect(r.evidence).toMatchObject({
      provider: "stripe",
      verdict: "pass",
      object_id: "re_1",
      amount_minor: "5000",
      currency: "USD",
      matched_by: "reported",
      error: null,
    });
    // Evidence is ids, statuses, amounts and times: no body, no card, no customer.
    expect(Object.keys(r.evidence as object).sort()).toEqual(
      [
        "amount_minor",
        "created_at",
        "currency",
        "error",
        "failed",
        "matched_by",
        "object_id",
        "object_status",
        "provider",
        "verdict",
      ].sort(),
    );
    expect(f.calls.every((c) => c.method === "GET")).toBe(true);
  });

  it("never VERIFIED: an older refund of the same payment, wrong amount, wrong currency, failed or canceled", async () => {
    const cases: [string, Partial<typeof REFUND>, string][] = [
      ["old", { created: t0s - 3600 }, "object_older_than_token"],
      ["amount", { amount: "4999" }, "amount"],
      ["currency", { currency: "eur" }, "currency"],
      ["failed", { status: "failed" }, "status"],
      ["canceled", { status: "canceled" }, "status"],
    ];
    for (const [, patch, failed] of cases) {
      const r = await read(fakeStripe([{ ...REFUND, ...patch }]));
      expect(r.result).toBe("fail");
      expect(r.evidence).toMatchObject({ verdict: "mismatch", failed, error: null });
    }
  });

  // Codex round 2 (#771), founder's order 5/12 (#278 7440565597). Stripe stamps a whole second, so a
  // refund in the very second of the token cannot be told from one made just before it: it is not
  // a pass (the earlier one-second window is withdrawn), it is unknown, ending self_reported.
  it("a refund made in the same second as the token is unknown, never a pass; one second before fails, one after passes", async () => {
    for (const issued of [T0, "2026-12-05T10:00:00.900Z", "2026-12-05T09:59:59.999Z"]) {
      const same = Math.floor(Date.parse(issued) / 1000);
      const r = await read(fakeStripe([{ ...REFUND, created: same }]), "re_1", issued);
      expect(r.result, issued).toBe("unknown");
      expect(r.evidence).toMatchObject({ verdict: "unknown", error: "same_second_as_token" });
    }
    expect((await read(fakeStripe([{ ...REFUND, created: t0s + 1 }]))).result).toBe("pass");
    expect((await read(fakeStripe([{ ...REFUND, created: t0s - 1 }]))).result).toBe("fail");
    // Without a reported id the search never picks a same-second refund either, and says why.
    const s = await read(fakeStripe([{ ...REFUND, created: t0s }]), null);
    expect(s.result).toBe("unknown");
    expect(s.evidence).toMatchObject({ error: "same_second_as_token" });
  });

  it("a reported id that is a refund of ANOTHER payment is a mismatch (wrong_parent); one that exists nowhere is unknown", async () => {
    // The port reads the reported refund by id as well (GET /v1/refunds/re_1), so it can see
    // that it belongs to pi_other: determinable, hence a mismatch (F1 §8.2), not "not found".
    const elsewhere = fakeStripe([{ ...REFUND, payment_intent: "pi_other" }]);
    const r = await read(elsewhere);
    expect(r.result).toBe("fail");
    expect(r.evidence).toMatchObject({ verdict: "mismatch", failed: "wrong_parent", error: null });
    expect(elsewhere.calls.every((c) => c.method === "GET")).toBe(true);
    // Nothing of that name at all: not found, so unknown (never a fail).
    const none = await read(fakeStripe([{ ...REFUND, id: "re_9" }]));
    expect(none.result).toBe("unknown");
    expect(none.evidence).toMatchObject({ verdict: "unknown", error: "reported_not_in_payment" });
    // A port that lists another payment's refund under this payment's list is caught too.
    const f = fakeStripe([REFUND]);
    const port = f.port({ token_issued_at: T0, reported_object_id: "re_1" });
    const lying = await port({
      provider: "stripe",
      operation: "refunds_for_payment",
      params: plan() as never,
      action_id: "a1",
    });
    const bad =
      lying.result === "ok"
        ? { ...lying, objects: lying.objects.map((o) => ({ ...o, payment_intent: "pi_other" })) }
        : lying;
    const w = judgeStripeRefund(plan(), bad);
    expect(w.result).toBe("fail");
    expect(w.evidence).toMatchObject({ failed: "wrong_parent" });
  });

  it("pending is not a pass and not a fail: unknown", async () => {
    const r = await read(fakeStripe([{ ...REFUND, status: "pending" }]));
    expect(r.result).toBe("unknown");
  });

  it("no answer is inconclusive, never a fail: no credential, provider down, a cut list", async () => {
    for (const [mode, error] of [
      ["no_credential", "no_credential"],
      ["unavailable", "provider_unavailable"],
    ] as const) {
      const f = fakeStripe([REFUND]);
      f.state.mode = mode;
      const r = await read(f);
      expect(r.result).toBe("unknown");
      expect(r.evidence).toMatchObject({ verdict: "unknown", error });
    }
    const f = fakeStripe([REFUND]);
    f.state.mode = "truncated";
    const r = await read(f);
    expect(r.result).toBe("unknown");
    expect(r.evidence).toMatchObject({ error: "list_truncated" });
  });

  it("with no reported id (recovery of UNKNOWN): one matching refund after the token passes; none or two do not", async () => {
    const found = await read(fakeStripe([REFUND]), null);
    expect(found.result).toBe("pass");
    // C4 nit 3: a refund found by search is marked as such (a person may have made it by hand).
    expect(found.evidence).toMatchObject({ matched_by: "search", object_id: "re_1" });
    expect((await read(fakeStripe([{ ...REFUND, created: t0s - 5 }]), null)).result).toBe(
      "unknown",
    );
    const two = fakeStripe([REFUND, { ...REFUND, id: "re_2", created: t0s + 40 }]);
    const r = await read(two, null);
    expect(r.result).toBe("unknown");
    expect(r.evidence).toMatchObject({ error: "ambiguous" });
  });

  it("the plan is checked: a read that answers another payment's plan proves nothing", () => {
    const f = fakeStripe([REFUND]);
    expect(
      judgeStripeRefund(
        { nonsense: true },
        {
          result: "ok",
          context: { token_issued_at: T0, reported_object_id: "re_1" },
          objects: [],
          truncated: false,
        },
      ).result,
    ).toBe("unknown");
    expect(f.calls).toEqual([]);
  });
});

describe("observe_result (leaving UNKNOWN)", () => {
  const ctx = (ports: Record<string, unknown>) => ({
    org_id: "org-a",
    action_id: "a1",
    snapshot: snap(),
    credential_ref: null,
    ports,
  });
  const observe = async (c: Parameters<NonNullable<typeof adapter.observe_result>>[0]) =>
    (await adapter.observe_result?.(c)) ?? never();

  it("present on a pass, not_seen on a mismatch or nothing, inconclusive without a port or answer", async () => {
    const f = fakeStripe([REFUND]);
    const port = f.port({ token_issued_at: T0, reported_object_id: "re_1" });
    const present = await observe(ctx({ [CONNECTOR_READ_PORT]: port }));
    expect(present).toMatchObject({ kind: "present", external_action_id: "re_1" });

    const old = fakeStripe([{ ...REFUND, created: t0s - 10 }]);
    expect(
      (
        await observe(
          ctx({
            [CONNECTOR_READ_PORT]: old.port({ token_issued_at: T0, reported_object_id: "re_1" }),
          }),
        )
      ).kind,
    ).toBe("not_seen");

    expect(await observe(ctx({}))).toEqual({ kind: "inconclusive", code: "no_port" });
    const down = fakeStripe([REFUND]);
    down.state.mode = "unavailable";
    expect(
      await observe(
        ctx({
          [CONNECTOR_READ_PORT]: down.port({ token_issued_at: T0, reported_object_id: "re_1" }),
        }),
      ),
    ).toEqual({ kind: "inconclusive", code: "provider_unavailable" });
  });
});
