// The confirmation contracts of ADR-034 §3 under hostile values. The contract test of each rule
// pins it once. Here, every key of the signed payload is replaced by values a JSON file can
// carry (another type, a form that looks right, a newline, a full-width digit, an impossible date,
// an unsafe integer) and nothing but the real forms passes; the keys are removed one at a time;
// objects that are another receipt's payload never pass as this one; the requests and the link
// view admit no key beyond their allowlist, whatever name it carries; and a JSON text with a
// `__proto__` key is a refusal, not a pollution.
import { describe, expect, it } from "vitest";
import {
  CheckConfirmationEmailRequest,
  ConfirmationConfirmRequest,
  ConfirmationPayload,
  ConfirmationViewRequest,
  ConfirmationViewV1,
  CreateConfirmationLinkRequest,
  CreateConfirmationRequest,
  PutConfirmationEmailRequest,
} from "../src/api/confirmations.js";

const ID = "0a1b2c3d-0000-4000-8000-000000000001";
const ID2 = "0a1b2c3d-0000-4000-8000-000000000002";
const good = {
  iss: "https://api.levyrail.com",
  schema: "levyrail.confirmation.v1",
  confirmation_id: ID,
  receipt_kind: "action",
  receipt_id: ID2,
  receipt_version: 3,
  receipt_payload_sha256: "b".repeat(64),
  as: "agency",
  channel: "session",
  withdraws: null,
  confirmed_at: "2026-12-24T23:00:00.000Z",
};
const ok = (o: Record<string, unknown>) => ConfirmationPayload.safeParse(o).success;
/**
 * The base for a change of one key. `as` and `channel` are tied by a rule between keys, so a bad
 * value of one is built beside a partner that satisfies that rule: the refusal is then the closed
 * set's own and not the rule's.
 */
const baseFor = (k: string): Record<string, unknown> =>
  k === "as"
    ? { ...good, channel: "email_link" }
    : k === "channel"
      ? { ...good, as: "client" }
      : good;
const with_ = (k: string, v: unknown) => ({ ...baseFor(k), [k]: v });

/** Values that are not any key's real form, whatever the key. */
const HOSTILE: unknown[] = [
  undefined, null, true, false, 0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY,
  Number.MAX_SAFE_INTEGER + 1, "", " ", "\n", [], {}, [ID], { a: 1 }, "null", "true", "0",
]; // prettier-ignore

describe("every key of the signed payload takes only its own form", () => {
  it("the original passes, and so does each base used below", () => {
    expect(ok(good)).toBe(true);
    expect(ok({ ...baseFor("as"), as: "client" })).toBe(true);
    expect(ok({ ...baseFor("channel"), channel: "email_link" })).toBe(true);
  });

  it.each(Object.keys(good))("%s: no other kind of value passes", (key) => {
    for (const v of HOSTILE) {
      if (key === "withdraws" && v === null) continue;
      expect(ok(with_(key, v)), `${key} = ${JSON.stringify(v)}`).toBe(false);
    }
  });

  it.each(Object.keys(good))("%s: removed, it is refused", (key) => {
    const rest = Object.fromEntries(Object.entries(baseFor(key)).filter(([k]) => k !== key));
    expect(ok(rest)).toBe(false);
  });

  it("an id is a lower-case UUID and nothing that contains one", () => {
    for (const key of ["confirmation_id", "receipt_id"] as const) {
      for (const v of [
        `${ID}\n`,
        ` ${ID}`,
        `${ID} `,
        ID.toUpperCase(),
        ID.replace(/-/g, ""),
        `{${ID}}`,
        `urn:uuid:${ID}`,
        ID.slice(0, -1),
        `${ID}0`,
        ID.replace("0a1b", "０a1b"),
        ID.replace("-", "\u2011"),
      ])
        // prettier-ignore
        expect(ok(with_(key, v)), `${key} = ${JSON.stringify(v)}`).toBe(false);
    }
    expect(ok(with_("withdraws", `${ID2}\n`))).toBe(false);
    expect(ok(with_("withdraws", ID2.toUpperCase()))).toBe(false);
  });

  it("the issuer is an origin: no path, query, user, upper case, newline or other scheme", () => {
    expect(ok(with_("iss", "http://localhost:8080"))).toBe(true);
    for (const v of [
      "https://api.levyrail.com/",
      "https://api.levyrail.com\n",
      "https://API.levyrail.com",
      "http://api.levyrail.com",
      "https://x@api.levyrail.com",
      "https://api.levyrail.com?x=1",
      "https://api.levyrail.com#x",
      "https://api.levyrail.com/v1",
      "https://api.levyrail.com:99999999",
      "https://-api.levyrail.com",
      "ftp://api.levyrail.com",
      "api.levyrail.com",
      "https://",
    ])
      // prettier-ignore
      expect(ok(with_("iss", v)), v).toBe(false);
  });

  it("the payload hash is 64 lower-case hex digits and nothing around them", () => {
    for (const v of [
      "B".repeat(64),
      "b".repeat(63),
      "b".repeat(65),
      `${"b".repeat(64)}\n`,
      ` ${"b".repeat(64)}`,
      `sha256:${"b".repeat(64)}`,
      "g".repeat(64),
      "\uff42".repeat(64),
    ])
      // prettier-ignore
      expect(ok(with_("receipt_payload_sha256", v)), v).toBe(false);
  });

  it("the time is RFC 3339 UTC with three fraction digits and `Z`, and a date that exists", () => {
    for (const v of [
      "2026-12-24T23:00:00Z",
      "2026-12-24T23:00:00.0Z",
      "2026-12-24T23:00:00.00Z",
      "2026-12-24T23:00:00.0000Z",
      "2026-12-24T23:00:00.000z",
      "2026-12-24t23:00:00.000Z",
      "2026-12-24T23:00:00.000+00:00",
      "2026-12-24T23:00:00.000-00:00",
      "2026-12-24T23:00:00.000+01:00",
      "2026-12-24 23:00:00.000Z",
      "2026-12-24T23:00:00.000Z\n",
      " 2026-12-24T23:00:00.000Z",
      "2026-02-30T00:00:00.000Z",
      "2026-13-01T00:00:00.000Z",
      "2026-12-24T24:00:00.000Z",
      "2026-12-24T23:60:00.000Z",
      "2026-12-24T23:00:60.000Z",
      "2026-12-24T23:59:60.000Z",
      "+002026-12-24T23:00:00.000Z",
      "20261224T230000.000Z",
      "2026-12-24",
      "1735084800",
      "２０２６-12-24T23:00:00.000Z",
      "2026-12-24T23:00:00,000Z",
      "0000-01-01T00:00:00.000Z", // year 0: the verifiers refuse it, so the contract does too
      "0000-12-31T23:59:59.999Z",
    ])
      // prettier-ignore
      expect(ok(with_("confirmed_at", v)), v).toBe(false);
    expect(ok(with_("confirmed_at", "2024-02-29T00:00:00.000Z"))).toBe(true); // a real leap day
    expect(ok(with_("confirmed_at", "2026-02-29T00:00:00.000Z"))).toBe(false); // not a leap year
    expect(ok(with_("confirmed_at", "0001-01-01T00:00:00.000Z"))).toBe(true); // the first year the verifiers read
  });

  it("the version is a safe positive integer", () => {
    for (const v of [0, -1, 1.5, 2 ** 53, Number.MAX_SAFE_INTEGER + 1, 1e21, "3", [3], { v: 3 }])
      expect(ok(with_("receipt_version", v)), JSON.stringify(v)).toBe(false);
    expect(ok(with_("receipt_version", Number.MAX_SAFE_INTEGER))).toBe(true);
  });

  it("the closed values are closed: case, whitespace and look-alikes do not pass", () => {
    for (const [key, vs] of [
      [
        "receipt_kind",
        ["Action", "ACTION", "action ", "action\n", "actions", "verification\u200b"],
      ],
      ["as", ["Agency", "agency ", "client\n", "admin", "agent"]],
      ["channel", ["Session", "email", "email_link ", "api", "email-link"]],
      [
        "schema",
        [
          "levyrail.confirmation.v2",
          "levyrail.confirmation.v1 ",
          "Levyrail.confirmation.v1",
          "levyrail.receipt.v1",
        ],
      ],
    ] as const)
      // prettier-ignore
      for (const v of vs) expect(ok(with_(key, v)), `${key} = ${v}`).toBe(false);
  });

  it("the three rules between keys hold for every pair, not only the sample", () => {
    for (const as of ["agency", "client"])
      for (const channel of ["session", "email_link"])
        expect(ok({ ...good, as, channel })).toBe((as === "agency") === (channel === "session"));
    for (const version of [1, 2, 3])
      expect(ok({ ...good, receipt_kind: "verification", receipt_version: version })).toBe(
        version === 1,
      );
    expect(ok({ ...good, withdraws: good.confirmation_id })).toBe(false);
    expect(ok({ ...good, as: "client", channel: "email_link", withdraws: ID2 })).toBe(true);
  });

  it("another receipt's payload, or one with an extra key of any name, never passes", () => {
    for (const extra of ["name", "email", "org_id", "user_id", "agent_id", "key_id", "address", "__proto__x", "constructor", ""])
      expect(ok({ ...good, [extra]: "x" }), extra).toBe(false); // prettier-ignore
    expect(ok({ ...good, schema: "levyrail.verification_receipt.v1" })).toBe(false);
    // a payload of another kind with every key of this one: only its schema tells them apart
    expect(ok({ ...good, schema: "levyrail.receipt.v1" })).toBe(false);
    expect(ok({ iss: good.iss, schema: "levyrail.receipt.v1", action_id: ID })).toBe(false);
  });

  it("a JSON text with a __proto__ or constructor key is refused and pollutes nothing", () => {
    for (const text of [
      JSON.stringify(good).replace("{", '{"__proto__":{"admin":true},'),
      JSON.stringify(good).replace("{", '{"constructor":{"prototype":{"admin":true}},'),
    ]) {
      expect(ok(JSON.parse(text) as Record<string, unknown>)).toBe(false);
      expect(({} as Record<string, unknown>)["admin"]).toBeUndefined();
    }
  });
});

describe("the requests and the link view admit no key beyond their allowlist", () => {
  const strangers = [
    "__proto__",
    "constructor",
    "org_id",
    "client_id",
    "client",
    "email",
    "user_id",
    "as ",
    " as",
  ];

  it("confirming as the agency, or withdrawing: exactly one of the two shapes, never both or neither", () => {
    const parse = (v: unknown) => CreateConfirmationRequest.safeParse(v).success;
    expect(parse({ as: "agency" })).toBe(true);
    expect(parse({ withdraws: ID })).toBe(true);
    for (const v of [
      {},
      [],
      null,
      "agency",
      { as: "client" },
      { as: "Agency" },
      { as: "agency", withdraws: ID },
      { as: "agency", client: ID },
      { withdraws: null },
      { withdraws: "" },
      { withdraws: [ID] },
      { withdraws: ID, as: "client" },
      { withdraws: `${ID}\n` },
      { as: ["agency"] },
    ])
      // prettier-ignore
      expect(parse(v), JSON.stringify(v)).toBe(false);
    for (const k of strangers) expect(parse({ as: "agency", [k]: ID }), k).toBe(false);
  });

  it("the link request is empty; the client is never named in it", () => {
    expect(CreateConfirmationLinkRequest.safeParse({}).success).toBe(true);
    for (const k of strangers)
      expect(CreateConfirmationLinkRequest.safeParse({ [k]: ID }).success, k).toBe(false);
    for (const v of [null, [], "", 0])
      expect(CreateConfirmationLinkRequest.safeParse(v).success).toBe(false);
  });

  it("the token is 22 base64url characters and nothing around them, in both link routes", () => {
    const token = "A".repeat(22);
    for (const schema of [ConfirmationViewRequest, ConfirmationConfirmRequest]) {
      expect(schema.safeParse({ token }).success).toBe(true);
      for (const t of [
        "",
        "A".repeat(21),
        "A".repeat(23),
        `${token}\n`,
        ` ${token}`,
        `${token}=`,
        "A".repeat(21) + "+",
        "A".repeat(21) + "/",
        "A".repeat(21) + ".",
        `${"A".repeat(21)}\u00c9`,
        "\uff21".repeat(22),
        "A".repeat(11) + " " + "A".repeat(10),
        null,
        22,
        [token],
        { token },
      ])
        // prettier-ignore
        expect(schema.safeParse({ token: t }).success, JSON.stringify(t)).toBe(false);
      for (const k of strangers)
        expect(schema.safeParse({ token, [k]: "x" }).success, k).toBe(false);
      expect(schema.safeParse({}).success).toBe(false);
    }
  });

  it("the e-mail code is six digits: no sign, space, letter, full-width digit or newline", () => {
    expect(CheckConfirmationEmailRequest.safeParse({ code: "012345" }).success).toBe(true);
    for (const k of strangers)
      expect(CheckConfirmationEmailRequest.safeParse({ code: "012345", [k]: 1 }).success, k).toBe(
        false,
      );
    for (const c of ["12345", "1234567", "12345a", "+12345", "-12345", " 12345", "12345 ", "123456\n", "１２３４５６", "1e5555", "0x1234", 123456, null])
      expect(CheckConfirmationEmailRequest.safeParse({ code: c }).success, String(c)).toBe(false); // prettier-ignore
  });

  it("the address request names no other field, and a header-style address is not an address", () => {
    expect(PutConfirmationEmailRequest.safeParse({ email: "a@b.test" }).success).toBe(true);
    for (const email of ["a@b.test\r\nBcc: x@y.test", "a b@c.test", "@b.test", ""])
      expect(PutConfirmationEmailRequest.safeParse({ email }).success, JSON.stringify(email)).toBe(false); // prettier-ignore
    for (const k of strangers)
      expect(PutConfirmationEmailRequest.safeParse({ email: "a@b.test", [k]: 1 }).success, k).toBe(
        false,
      );
  });

  const view = {
    type: "notion.create_page",
    verdict: "VERIFIED",
    checks: [{ check: "title", result: "pass", checked_at: "2026-12-24T23:00:00.000Z" }],
    signature_status: "signed",
    agency_display_name: "Acme",
    client_confirmed_version: null,
  };

  it("the link page shows its allowlist and no payload, cost, policy, address or id of a person", () => {
    expect(ConfirmationViewV1.safeParse(view).success).toBe(true);
    for (const extra of ["payload", "cost", "policy", "email", "address", "user_id", "agent_id", "key_id", "org_id", "receipt_id", "evidence", "client_name"])
      expect(ConfirmationViewV1.safeParse({ ...view, [extra]: "x" }).success, extra).toBe(false); // prettier-ignore
    for (const verdict of ["MISMATCH", "NOT_FOUND", "PENDING", "UNVERIFIABLE", "verified", "UNKNOWN", null])
      expect(ConfirmationViewV1.safeParse({ ...view, verdict }).success, String(verdict)).toBe(false); // prettier-ignore
    // The version the page acts on: null or a safe positive integer, and always present.
    for (const v of [1, 7, Number.MAX_SAFE_INTEGER])
      expect(ConfirmationViewV1.safeParse({ ...view, client_confirmed_version: v }).success).toBe(
        true,
      );
    for (const v of [0, -1, 1.5, 2 ** 53, "3", true, [3], {}, Number.NaN])
      expect(
        ConfirmationViewV1.safeParse({ ...view, client_confirmed_version: v }).success,
        JSON.stringify(v),
      ).toBe(false);
    const noVersion = Object.fromEntries(
      Object.entries(view).filter(([k]) => k !== "client_confirmed_version"),
    );
    expect(ConfirmationViewV1.safeParse(noVersion).success).toBe(false);
    expect(ConfirmationViewV1.safeParse({ ...view, checks: [] }).success).toBe(false);
    expect(
      ConfirmationViewV1.safeParse({ ...view, checks: Array(65).fill(view.checks[0]) }).success,
    ).toBe(false);
    expect(
      ConfirmationViewV1.safeParse({ ...view, checks: [{ ...view.checks[0], evidence: {} }] })
        .success,
    ).toBe(false);
    expect(
      ConfirmationViewV1.safeParse({ ...view, checks: [{ ...view.checks[0], check: "Title" }] })
        .success,
    ).toBe(false);
  });
});
