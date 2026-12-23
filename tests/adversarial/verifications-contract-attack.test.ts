// ADR-032 attack cases for the verify-only contract (C10, independent tester). They go beyond the
// contract's own cases (tests/contract/verifications-contract.test.ts): hostile spellings of
// `since` and of ids, a verdict function fed rows the types forbid, every order of reads, and a
// record that tries to carry a field it must never carry. Each case names the rule it protects.
import {
  CreateVerificationRequest,
  Since,
  VerificationV1,
  VERDICTS,
  finalVerdictOf,
  verdictOf,
  type VerificationReadOutcome,
} from "@levyrail/contracts/api";
import { describe, expect, it } from "vitest";

type Obj = Record<string, unknown>;

const SINCE = "2026-12-23T09:00:00.000Z";
const ID = "0190a7c2-2222-7000-8000-000000000001";
const body = (extra: Obj = {}): Obj => ({
  type: "notion.create_page",
  expected: { title: "Launch notes" },
  object: { id: "3f1c0d6e9a2b4c7d8e5f1a2b3c4d5e6f" },
  since: SINCE,
  ...extra,
});
const okBody = (v: unknown) => CreateVerificationRequest.safeParse(v).success;

const done = (extra: Obj = {}): Obj => ({
  verification_id: ID,
  state: "done",
  type: "notion.create_page",
  provider: "notion",
  account: null,
  object_id: "abc",
  since: SINCE,
  since_by: "caller",
  tier: "lite",
  verdict: "VERIFIED",
  code: null,
  failed: null,
  counts: {},
  matched_by: "reported",
  duplicate_of: null,
  rechecks_of: null,
  external: null,
  cost: { state: "known", amount_micros: "0" },
  signature: "pending",
  created_at: "2026-12-23T09:01:00.000Z",
  decided_at: "2026-12-23T09:01:01.000Z",
  ...extra,
});
const okRecord = (v: unknown) => VerificationV1.safeParse(v).success;

describe("since: hostile spellings of the one accepted form (ADR-032 §3.2, §3.6)", () => {
  // `since` is signed byte for byte: a second spelling of one instant is two signatures.
  const refused = [
    ["trailing newline", `${SINCE}\n`],
    ["leading space", ` ${SINCE}`],
    ["trailing space", `${SINCE} `],
    ["NUL at the end", `${SINCE}\u0000`],
    ["lower-case z", "2026-12-23T09:00:00.000z"],
    ["lower-case t", "2026-12-23t09:00:00.000Z"],
    ["space instead of T", "2026-12-23 09:00:00.000Z"],
    ["two fraction digits", "2026-12-23T09:00:00.00Z"],
    ["four fraction digits", "2026-12-23T09:00:00.0000Z"],
    ["no fraction", "2026-12-23T09:00:00Z"],
    ["comma fraction", "2026-12-23T09:00:00,000Z"],
    ["offset zero", "2026-12-23T09:00:00.000+00:00"],
    ["offset minus zero", "2026-12-23T09:00:00.000-00:00"],
    ["offset with the same instant", "2026-12-23T10:00:00.000+01:00"],
    ["leap second", "2026-12-31T23:59:60.000Z"],
    ["hour 24", "2026-12-23T24:00:00.000Z"],
    ["month 13", "2026-13-23T09:00:00.000Z"],
    ["day 00", "2026-12-00T09:00:00.000Z"],
    ["30 February", "2026-02-30T09:00:00.000Z"],
    ["29 February in a common year", "2026-02-29T09:00:00.000Z"],
    ["31 April", "2026-04-31T09:00:00.000Z"],
    ["minute 60", "2026-12-23T09:60:00.000Z"],
    ["extended year", "+002026-12-23T09:00:00.000Z"],
    ["negative year", "-002026-12-23T09:00:00.000Z"],
    ["five digit year", "12026-12-23T09:00:00.000Z"],
    ["Arabic-Indic digits", "٢٠٢٦-١٢-٢٣T٠٩:٠٠:٠٠.٠٠٠Z"],
    ["full-width digits", "２０２６-12-23T09:00:00.000Z"],
    ["date only", "2026-12-23"],
    ["epoch milliseconds", "1798016400000"],
    ["empty", ""],
  ] as const;
  for (const [name, value] of refused) {
    it(`refuses ${name}`, () => {
      expect(Since.safeParse(value).success, JSON.stringify(value)).toBe(false);
      expect(okBody(body({ since: value }))).toBe(false);
    });
  }

  it("refuses a value that is not a string (number, Date, null, array, object)", () => {
    for (const v of [1798016400000, new Date(SINCE), null, [SINCE], { since: SINCE }, true])
      expect(okBody(body({ since: v }))).toBe(false);
  });

  it("accepts the 29th of February of a leap year and the two edges of the clock", () => {
    for (const v of [
      "2028-02-29T09:00:00.000Z",
      "2026-01-01T00:00:00.000Z",
      "2026-12-31T23:59:59.999Z",
    ])
      expect(Since.safeParse(v).success, v).toBe(true);
  });
});

describe("object.id and external ids: printable ASCII, no way to smuggle a line (ADR-032 §3.2)", () => {
  const bad = [
    ["empty", ""],
    ["space inside", "a b"],
    ["tab", "a\tb"],
    ["newline", "a\nb"],
    ["trailing newline", "abc\n"],
    ["carriage return", "abc\r"],
    ["NUL", "a\u0000b"],
    ["DEL", "a\u007fb"],
    ["non-ASCII", "caf\u00e9"],
    ["zero-width space", "a\u200bb"],
    ["right-to-left mark", "a\u200fb"],
    ["256 characters", "a".repeat(256)],
  ] as const;
  for (const [name, id] of bad) {
    it(`refuses ${name} as object.id`, () => {
      expect(okBody(body({ object: { id } })), JSON.stringify(id)).toBe(false);
    });
    it(`refuses ${name} as external.action_id`, () => {
      expect(okBody(body({ external: { action_id: id } })), JSON.stringify(id)).toBe(false);
    });
  }

  it("accepts 255 printable characters, every punctuation mark, and nothing more", () => {
    expect(okBody(body({ object: { id: "a".repeat(255) } }))).toBe(true);
    const punct = Array.from({ length: 0x7e - 0x21 + 1 }, (_, i) => String.fromCharCode(0x21 + i));
    expect(okBody(body({ object: { id: punct.join("") } }))).toBe(true);
  });

  it("takes trace_id only as 32 lower-case hex characters", () => {
    const good = "0af7651916cd43dd8448eb211c80319c";
    expect(okBody(body({ external: { trace_id: good } }))).toBe(true);
    for (const t of [
      good.toUpperCase(),
      good.slice(1),
      `${good}0`,
      `${good}\n`,
      good.replace("a", "g"),
      "00000000-0000-0000-0000-000000000000",
    ])
      expect(okBody(body({ external: { trace_id: t } })), t).toBe(false);
  });
});

describe("the body names no tenant and no hidden field (rule 2)", () => {
  const names = [
    "org_id",
    "client_id",
    "agent_id",
    "user_id",
    "org",
    "tenant",
    "tenant_id",
    "organization_id",
    "api_key_id",
    "caller",
    "duplicate_of",
    "rechecks_of",
    "verdict",
    "state",
    "signature",
    "cost",
    "idempotency_key",
  ];
  for (const n of names)
    it(`refuses ${n} at the top level`, () => {
      expect(okBody(body({ [n]: ID }))).toBe(false);
    });

  it("refuses a __proto__ key written as JSON", () => {
    expect(
      okBody(
        JSON.parse(
          `{"type":"notion.create_page","expected":{},"since":"${SINCE}","__proto__":{"org_id":"x"}}`,
        ),
      ),
    ).toBe(false);
  });

  it("refuses a tenant field inside object and inside external", () => {
    expect(okBody(body({ object: { id: "a", org_id: ID } }))).toBe(false);
    expect(okBody(body({ external: { source: "api", org_id: ID } }))).toBe(false);
  });

  it("refuses a source outside the closed list, in any spelling", () => {
    for (const s of ["API", "Api", "api ", "x402 ", "other2", "", "langchain\n"])
      expect(okBody(body({ external: { source: s } })), JSON.stringify(s)).toBe(false);
  });

  it("refuses tier and wait outside their lists, in any case", () => {
    for (const t of ["FULL", "Lite", "none", "", null, 1])
      expect(okBody(body({ tier: t })), String(t)).toBe(false);
    for (const w of ["SYNC", "Async", "maybe", "", null, 0])
      expect(okBody(body({ wait: w })), String(w)).toBe(false);
  });

  it("refuses an account that is not a uuid", () => {
    for (const a of [
      "",
      "1",
      "not-a-uuid",
      `${ID} `,
      `${ID}\n`,
      ID.toUpperCase().replace(/-/g, ""),
    ])
      expect(okBody(body({ account: a })), JSON.stringify(a)).toBe(false);
  });

  it("refuses an expected that is not a plain object", () => {
    for (const e of [null, [], [{}], "x", 1, true, undefined])
      expect(okBody(body({ expected: e })), typeof e).toBe(false);
  });

  it("refuses a body that is not an object", () => {
    for (const b of [null, [], "x", 1, undefined, [body()]]) expect(okBody(b)).toBe(false);
  });
});

describe("verdictOf: only a read that passed can verify (rules 6 and 9 of the ADR)", () => {
  const pass: VerificationReadOutcome = { result: "pass" };
  // Every read that is not a pass, with the code its row of the table allows.
  const notPass: VerificationReadOutcome[] = [
    { result: "fail", code: "title" },
    { result: "fail", code: "amount" },
    { result: "unknown", code: "item_not_found" },
    { result: "unknown", code: "pending" },
    { result: "unknown", code: "anything_else" },
    { result: "fail", code: "anything_else" },
    { port_error: "provider_unavailable" },
    { port_error: "unauthorized" },
    { port_error: "payload_gone" },
  ];

  it("is VERIFIED for no read list other than one or more passes", () => {
    expect(verdictOf([pass]).verdict).toBe("VERIFIED");
    expect(verdictOf([pass, pass, pass]).verdict).toBe("VERIFIED");
    expect(verdictOf([]).verdict).toBe("UNVERIFIABLE");
  });

  it("is never VERIFIED when any one read is not a pass, wherever it stands", () => {
    for (const bad of notPass)
      for (let n = 0; n <= 3; n++)
        for (let at = 0; at <= n; at++) {
          const reads: VerificationReadOutcome[] = Array.from({ length: n }, () => pass);
          reads.splice(at, 0, bad);
          expect(verdictOf(reads).verdict, JSON.stringify(reads)).not.toBe("VERIFIED");
        }
  });

  it("is never VERIFIED for rows the types forbid (a corrupt row is no pass)", () => {
    const garbage: unknown[] = [
      {},
      { result: "PASS" },
      { result: "ok" },
      { result: true },
      { result: 1 },
      { result: null },
      { result: undefined },
      { result: "pass ", code: null },
      { result: "passed" },
      { status: "pass" },
      { port_error: undefined },
      { port_error: null },
      { port_error: "" },
    ];
    for (const g of garbage) {
      const v = verdictOf([g as VerificationReadOutcome]);
      expect(v.verdict, JSON.stringify(g)).not.toBe("VERIFIED");
    }
    // A pass that also names a port error is read as the error, never as a pass.
    expect(verdictOf([{ result: "pass", port_error: "unauthorized" } as never]).verdict).not.toBe(
      "VERIFIED",
    );
  });

  it("answers a verdict of the closed list and a string-or-null code, whatever it is fed", () => {
    const codes = ["__proto__", "constructor", "toString", "hasOwnProperty", "length", "0", ""];
    for (const code of codes)
      for (const result of ["fail", "unknown"] as const) {
        const v = verdictOf([{ result, code }]);
        expect(VERDICTS).toContain(v.verdict);
        expect(v.verdict, `${result}/${code}`).toBe("UNVERIFIABLE");
        expect(v.code === null || typeof v.code === "string", `${result}/${code}`).toBe(true);
      }
    for (const port_error of ["__proto__", "constructor", "toString", "length"])
      expect(verdictOf([{ port_error }]).verdict).toBe("UNVERIFIABLE");
  });

  it("keeps the two tables apart: a code of the other result is UNVERIFIABLE", () => {
    // fail + NOT_FOUND code, unknown + MISMATCH code, pass-codes on non-passes.
    expect(verdictOf([{ result: "fail", code: "item_not_found" }]).verdict).toBe("UNVERIFIABLE");
    expect(verdictOf([{ result: "fail", code: "pending" }]).verdict).toBe("UNVERIFIABLE");
    expect(verdictOf([{ result: "unknown", code: "title" }]).verdict).toBe("UNVERIFIABLE");
    expect(verdictOf([{ result: "unknown", code: "amount" }]).verdict).toBe("UNVERIFIABLE");
  });

  it("does not stop at a pass that carries a code, and lets the first non-pass decide", () => {
    expect(
      verdictOf([{ result: "pass", code: "title" } as never, { result: "fail", code: "status" }]),
    ).toEqual({
      verdict: "MISMATCH",
      code: "status",
    });
    expect(
      verdictOf([pass, { result: "unknown", code: "pending" }, { result: "fail", code: "title" }]),
    ).toEqual({ verdict: "PENDING", code: "pending" });
    expect(
      verdictOf([{ port_error: "provider_unavailable" }, { result: "fail", code: "title" }])
        .verdict,
    ).toBe("PENDING");
  });

  it("is the same answer on the same reads (no state between calls)", () => {
    const reads: VerificationReadOutcome[] = [pass, { result: "fail", code: "text" }];
    const a = verdictOf(reads);
    reads.reverse();
    expect(verdictOf([pass, { result: "fail", code: "text" }])).toEqual(a);
    expect(verdictOf([{ result: "fail", code: "text" }, pass]).verdict).toBe("MISMATCH");
  });
});

describe("the record: a field that must never be there (ADR-032 §3.5, §3.8, rules 2 and 7)", () => {
  it("takes the documented done record (the baseline of the cases below)", () => {
    expect(okRecord(done())).toBe(true);
    expect(
      okRecord(done({ verdict: "MISMATCH", code: "title", failed: "title", matched_by: "search" })),
    ).toBe(true);
  });

  it("never echoes the caller's claim, the provider's content or a tenant", () => {
    for (const k of [
      "expected",
      "payload",
      "content",
      "body",
      "source",
      "observed",
      "provider_response",
      "org_id",
      "client_id",
      "agent_id",
      "api_key_id",
      "idempotency_key",
      "request_hash",
      "user_id",
    ])
      expect(okRecord(done({ [k]: { title: "secret" } })), k).toBe(false);
  });

  it("never lets counts carry a value, a negative, a fraction or an odd name", () => {
    expect(okRecord(done({ counts: { properties_checked: 3 } }))).toBe(true);
    for (const counts of [
      { properties_checked: -1 },
      { properties_checked: 1.5 },
      { properties_checked: "3" },
      { properties_checked: null },
      { properties_checked: Number.NaN },
      { properties_checked: Infinity },
      { title: { value: "Launch notes" } },
      { Title: 1 },
      { "title text": 1 },
      { "": 1 },
      { [`a${"b".repeat(64)}`]: 1 },
    ])
      expect(okRecord(done({ counts })), JSON.stringify(counts)).toBe(false);
  });

  it("declares zero cost in one spelling only, never pending, estimated or missing", () => {
    for (const cost of [
      { state: "known", amount_micros: "1" },
      { state: "known", amount_micros: "00" },
      { state: "known", amount_micros: "-0" },
      { state: "known", amount_micros: "0.0" },
      { state: "known", amount_micros: " 0" },
      { state: "known", amount_micros: 0 },
      { state: "known", amount_micros: null },
      { state: "known" },
      { state: "pending", amount_micros: "0" },
      { state: "estimated", amount_micros: "0" },
      { state: "known", amount_micros: "0", currency: "USD" },
      { amount_micros: "0" },
      null,
    ])
      expect(okRecord(done({ cost })), JSON.stringify(cost)).toBe(false);
    const d = done();
    delete d.cost;
    expect(okRecord(d)).toBe(false);
  });

  it("never shows a signature that is not a compact JWS, or a kid with a space", () => {
    const ok = { kid: "lr-202612-1dbed93a", jws: "aaa.bbb.ccc" };
    expect(okRecord(done({ signature: ok }))).toBe(true);
    for (const signature of [
      "signed",
      "PENDING",
      {},
      { kid: ok.kid },
      { jws: ok.jws },
      { ...ok, jws: "aaa.bbb" },
      { ...ok, jws: "aaa.bbb.ccc.ddd" },
      { ...ok, jws: "aaa.bbb.c c" },
      { ...ok, jws: "aaa..ccc" },
      { ...ok, jws: "aaa.bbb.ccc\n" },
      { ...ok, kid: "lr 1" },
      { ...ok, kid: "" },
      { ...ok, kid: "k".repeat(129) },
      { ...ok, alg: "none" },
      false,
    ])
      expect(okRecord(done({ signature })), JSON.stringify(signature)).toBe(false);
  });

  it("holds every state invariant when the fields lie in pairs", () => {
    // A MISMATCH record that also claims to be a duplicate or a hint, a VERIFIED with a failed code…
    expect(okRecord(done({ verdict: "MISMATCH", code: "title", duplicate_of: ID }))).toBe(false);
    expect(okRecord(done({ verdict: "NOT_FOUND", code: "item_not_found", failed: "title" }))).toBe(
      false,
    );
    expect(okRecord(done({ verdict: "VERIFIED", failed: "title" }))).toBe(false);
    expect(okRecord(done({ verdict: "VERIFIED", code: "same_second_as_token" }))).toBe(false);
    expect(
      okRecord(done({ verdict: "PENDING", code: "pending", hint: "send an earlier since" })),
    ).toBe(false);
    expect(
      okRecord(
        done({
          verdict: "UNVERIFIABLE",
          code: "same_second_as_token",
          hint: "send an earlier since",
        }),
      ),
    ).toBe(true);
    expect(okRecord(done({ verdict: "UNVERIFIABLE", code: "same_second_as_token" }))).toBe(false);
    expect(
      okRecord(
        done({ verdict: "UNVERIFIABLE", code: "same_second_as_token", hint: "use another since" }),
      ),
    ).toBe(false);
    expect(okRecord(done({ verdict: "VERIFIED", duplicate_of: ID }))).toBe(true);
  });

  it("holds the reading record to nothing decided, whichever single field is set", () => {
    const reading = (extra: Obj = {}) =>
      done({
        state: "reading",
        verdict: null,
        code: null,
        matched_by: null,
        signature: null,
        decided_at: null,
        ...extra,
      });
    expect(okRecord(reading())).toBe(true);
    for (const extra of [
      { verdict: "VERIFIED" },
      { verdict: "PENDING", code: "pending" },
      { code: "pending" },
      { matched_by: "reported" },
      { signature: "pending" },
      { signature: { kid: "k", jws: "a.b.c" } },
      { decided_at: "2026-12-23T09:01:01.000Z" },
      { failed: "title" },
      { duplicate_of: ID },
    ])
      expect(okRecord(reading(extra)), JSON.stringify(extra)).toBe(false);
  });

  it("answers since in the one spelling and since_by as the caller, never the server's guess", () => {
    for (const since of ["2026-12-23T09:00:00Z", "2026-12-23T09:00:00.00Z", `${SINCE}\n`])
      expect(okRecord(done({ since })), since).toBe(false);
    for (const since_by of ["server", "token", "", null])
      expect(okRecord(done({ since_by })), String(since_by)).toBe(false);
  });
});

describe("finalVerdictOf: a full verification never ends PENDING; a lite one may (§3.3)", () => {
  const pass = { result: "pass" } as const;
  const pending: VerificationReadOutcome[] = [
    { result: "unknown", code: "pending" },
    { result: "unknown", code: "not_published" },
    { port_error: "provider_unavailable" },
  ];

  it("full: PENDING becomes UNVERIFIABLE with the code of that read, whichever read it is", () => {
    for (const p of pending) {
      for (const reads of [[p], [pass, p], [pass, pass, p], [p, pass]]) {
        const v = finalVerdictOf(reads, "full");
        const code = "port_error" in p ? p.port_error : p.code;
        expect(v, JSON.stringify(reads)).toEqual({ verdict: "UNVERIFIABLE", code });
      }
    }
  });

  it("lite: PENDING is final as it is, with its code", () => {
    for (const p of pending) {
      const v = finalVerdictOf([pass, p], "lite");
      expect(v.verdict, JSON.stringify(p)).toBe("PENDING");
      expect(v.code).toBe("port_error" in p ? p.port_error : p.code);
    }
  });

  it("every other verdict is the verdict of the reads, for either tier", () => {
    const rows: [VerificationReadOutcome[], string][] = [
      [[pass, pass], "VERIFIED"],
      [[pass, { result: "fail", code: "title" }], "MISMATCH"],
      [[{ result: "unknown", code: "page_not_found" }], "NOT_FOUND"],
      [[{ port_error: "unauthorized" }], "UNVERIFIABLE"],
      [[], "UNVERIFIABLE"],
    ];
    for (const tier of ["lite", "full"] as const)
      for (const [reads, verdict] of rows) {
        expect(finalVerdictOf(reads, tier), `${tier} ${JSON.stringify(reads)}`).toEqual(
          verdictOf(reads),
        );
        expect(finalVerdictOf(reads, tier).verdict).toBe(verdict);
      }
  });

  it("a full verification is never VERIFIED unless every read passed", () => {
    for (const p of pending) expect(finalVerdictOf([pass, p], "full").verdict).not.toBe("VERIFIED");
    expect(finalVerdictOf([], "full").verdict).not.toBe("VERIFIED");
  });
});
