// LEV-014: the public shapes of ADR-005 — magic link, session, API keys, usage, publication and
// the public receipt (docs/api-spec-v1.md §6). Every negative case changes one part of a valid
// example, so it can only fail for the reason its name gives.
import {
  ApiKeyV1,
  CreateApiKeyRequest,
  CreateApiKeyResponse,
  ListApiKeysQuery,
  ListApiKeysResponse,
  MagicLinkRequest,
  MagicLinkResponse,
  PublicReceiptV1,
  PublicationRequest,
  PublicationResponse,
  SessionResponse,
  UsageResponse,
  VerifyRequest,
  VerifyResponse,
  normalizeEmail,
} from "../../packages/contracts/src/api/index.js";
import { describe, expect, it } from "vitest";

const ID = "01900000-0000-7000-8000-000000000000";
const ID2 = "01900000-0000-7000-8000-000000000001";
const T = "2026-12-10T10:00:00Z";
const TOKEN = "A".repeat(43);
const PUBLIC_ID = "A".repeat(21) + "Q";

interface Parser {
  safeParse(value: unknown): { success: boolean };
}
const ok = (schema: Parser, value: unknown) => schema.safeParse(value).success;
const without = (o: object, field: string) =>
  Object.fromEntries(Object.entries(o).filter(([k]) => k !== field));
/** Every field of `valid` in turn changed to `bad`: each must fail alone. */
const eachBad = (schema: Parser, valid: object, field: string, bad: unknown[]) => {
  for (const b of bad)
    expect(ok(schema, { ...valid, [field]: b }), `${field} = ${JSON.stringify(b)}`).toBe(false);
};

describe("normalizeEmail, the one copy of the server's steps (C2, #312)", () => {
  const cp = String.fromCodePoint;
  it("composes, trims, lower-cases and composes again", () => {
    expect(normalizeEmail("Ada@Example.com")).toBe("ada@example.com");
    expect(normalizeEmail("  a@b.c \t")).toBe("a@b.c");
    expect(normalizeEmail(`e${cp(0x301)}@x.y`)).toBe(`${cp(0xe9)}@x.y`); // e + acute -> é
    // lower-casing J + caron leaves j + caron, which composes only the second time
    expect(normalizeEmail(`J${cp(0x30c)}@b.c`)).toBe(`${cp(0x1f0)}@b.c`);
  });

  it("refuses what has no single @ with text on both sides", () => {
    for (const bad of ["", "a", "@b.c", "a@", "a@@b.c", "a@b@c", "a b@c.d", "a@b .c"])
      expect(normalizeEmail(bad), JSON.stringify(bad)).toBeNull();
  });

  it("refuses a control or an invisible format character anywhere", () => {
    for (const code of [0x00, 0x07, 0x7f, 0x85, 0x200b, 0x200e, 0x202e, 0x2060, 0xfeff])
      expect(normalizeEmail(`a${cp(code)}b@c.d`), code.toString(16)).toBeNull();
  });

  it("counts 254 bytes of UTF-8 after the steps, not characters", () => {
    expect(normalizeEmail(`${"a".repeat(249)}@b.co`)).not.toBeNull(); // 254 bytes
    expect(normalizeEmail(`${"a".repeat(250)}@b.co`)).toBeNull(); // 255
    expect(normalizeEmail(`${cp(0xe9).repeat(124)}@b.co`)).not.toBeNull(); // 248 + 5 = 253
    expect(normalizeEmail(`${cp(0xe9).repeat(125)}@b.co`)).toBeNull(); // 250 + 5 = 255
  });
});

describe("magic link", () => {
  const request = { email: "Ada@Example.com", turnstile_token: "tok" };

  it("takes an address and a human-check token, and nothing else", () => {
    expect(ok(MagicLinkRequest, request)).toBe(true);
    for (const field of ["email", "turnstile_token"])
      expect(ok(MagicLinkRequest, without(request, field)), field).toBe(false);
    for (const field of ["org_id", "user_id", "client_id", "extra"])
      expect(ok(MagicLinkRequest, { ...request, [field]: ID }), field).toBe(false);
  });

  it("normalises the address as the server does: trimmed, lower case, one @, no blank or control", () => {
    for (const good of ["a@b", " Ada@Example.COM ", "ada+tag@example.com", "é@ü.de"])
      expect(ok(MagicLinkRequest, { ...request, email: good }), good).toBe(true);
    eachBad(MagicLinkRequest, request, "email", [
      "",
      "ab",
      "@b",
      "a@",
      "a@@b",
      "a@b@c",
      "a b@c.d",
      "a\tb@c.d",
      "a@b\nc",
      `a${String.fromCodePoint(0x200b)}@b.c`, // an invisible format character
      `a${String.fromCodePoint(0)}@b.c`,
      "a@" + "b".repeat(300),
    ]);
    // the limit is bytes of UTF-8, not characters: 126 two-byte characters and "@b" are 254 bytes
    expect(ok(MagicLinkRequest, { ...request, email: "é".repeat(126) + "@b" })).toBe(true); // 254 bytes
    expect(ok(MagicLinkRequest, { ...request, email: "é".repeat(126) + "@bc" })).toBe(false); // 255 bytes
    expect(ok(MagicLinkRequest, { ...request, email: "é".repeat(127) + "@b" })).toBe(false); // 256 bytes
    eachBad(MagicLinkRequest, request, "email", [123, null, ["a@b"]]);
  });

  it("composes the address first (NFC, ADR-005 §7.3), so the limit counts the composed bytes", () => {
    const decomposed = (n: number) => ("e" + String.fromCodePoint(0x301)).repeat(n);
    // one address typed composed or decomposed is one address: 126 of them are 254 bytes composed
    expect(ok(MagicLinkRequest, { ...request, email: `${decomposed(126)}@b` })).toBe(true);
    expect(ok(MagicLinkRequest, { ...request, email: `${decomposed(127)}@b` })).toBe(false);
    // the steps are the server's (NFC, trim, lower-case, NFC); a request only has to survive them
    const j = `J${String.fromCodePoint(0x30c)}@b.c`;
    expect(ok(MagicLinkRequest, { ...request, email: j })).toBe(true);
  });

  it("takes the human-check token as any string, and lets the check decide (C2, #312)", () => {
    // The route answers a missing or non-string token `400 validation_failed`, and every string,
    // the empty one and one over 2048 characters included, `400 turnstile_failed` (merged test of
    // the route): the shape of the body never tells a wrong token from a malformed one.
    for (const good of ["tok", "", "x".repeat(2048), "x".repeat(5000)])
      expect(ok(MagicLinkRequest, { ...request, turnstile_token: good }), String(good.length)).toBe(
        true,
      );
    eachBad(MagicLinkRequest, request, "turnstile_token", [1, null, true, {}, []]);
  });

  it("answers the same body for every address", () => {
    expect(ok(MagicLinkResponse, { status: "sent" })).toBe(true);
    for (const bad of [
      { status: "queued" },
      { status: "sent", known: true },
      {},
      { status: "SENT" },
    ])
      expect(ok(MagicLinkResponse, bad), JSON.stringify(bad)).toBe(false);
  });

  it("accepts any string as a token: a malformed one is the one invalid_token answer, not a 400", () => {
    for (const token of [TOKEN, "short", "", "x".repeat(10_000), "has space"])
      expect(ok(VerifyRequest, { token }), token.slice(0, 20)).toBe(true);
    expect(ok(VerifyRequest, {})).toBe(false);
    expect(ok(VerifyRequest, { token: 1 })).toBe(false);
    expect(ok(VerifyRequest, { token: TOKEN, org_id: ID })).toBe(false);
  });
});

describe("session", () => {
  const user = { id: ID, display_name: "Ada", email: "ada@example.com" };
  const org = { id: ID2, name: "Ada's workspace" };
  const verify = { user, org, csrf_token: "c".repeat(64), expires_at: T };
  const session = { user, org, expires_at: T, locked: false };

  it("answers a verified sign-in with user, org, csrf token and expiry", () => {
    expect(ok(VerifyResponse, verify)).toBe(true);
    for (const field of ["user", "org", "csrf_token", "expires_at"])
      expect(ok(VerifyResponse, without(verify, field)), field).toBe(false);
    expect(ok(VerifyResponse, { ...verify, locked: false })).toBe(false);
    expect(ok(VerifyResponse, { ...verify, extra: 1 })).toBe(false);
  });

  it("takes the csrf token as an opaque string of 16 to 256 url-safe characters", () => {
    for (const good of ["c".repeat(16), "c".repeat(256), "A1_-".repeat(8)])
      expect(ok(VerifyResponse, { ...verify, csrf_token: good }), good).toBe(true);
    eachBad(VerifyResponse, verify, "csrf_token", [
      "c".repeat(15),
      "c".repeat(257),
      "a b".repeat(8),
      "",
      1,
    ]);
  });

  it("shows the address composed: one spelling, the one the server stores", () => {
    const composed = `${String.fromCodePoint(0xe9)}@b.c`;
    const decomposed = `e${String.fromCodePoint(0x301)}@b.c`;
    const withEmail = (email: string) => ({ ...verify, user: { ...user, email } });
    expect(ok(VerifyResponse, withEmail(composed))).toBe(true);
    expect(ok(VerifyResponse, withEmail(decomposed))).toBe(false);
    // lower-case j with a caron composes to one character (U+01F0)
    expect(ok(VerifyResponse, withEmail(`${String.fromCodePoint(0x1f0)}@b.c`))).toBe(true);
    expect(ok(VerifyResponse, withEmail(`j${String.fromCodePoint(0x30c)}@b.c`))).toBe(false);
  });

  it("shows the user and the org by id and name, and the address in its normal form", () => {
    for (const bad of [
      { ...user, id: "x" },
      { ...user, display_name: 1 },
      { ...user, email: "Ada@Example.com" }, // an answer carries the normalised address
      { ...user, email: " ada@example.com" },
      { ...user, email: "ada" },
      { ...user, org_id: ID },
      without(user, "display_name"),
    ])
      expect(ok(VerifyResponse, { ...verify, user: bad }), JSON.stringify(bad)).toBe(false);
    for (const bad of [
      { ...org, id: "x" },
      { ...org, extra: 1 },
      without(org, "name"),
      { ...org, name: 1 },
    ])
      expect(ok(VerifyResponse, { ...verify, org: bad }), JSON.stringify(bad)).toBe(false);
  });

  it("shows the session with its lock state", () => {
    expect(ok(SessionResponse, session)).toBe(true);
    expect(ok(SessionResponse, { ...session, locked: true })).toBe(true);
    for (const field of ["user", "org", "expires_at", "locked"])
      expect(ok(SessionResponse, without(session, field)), field).toBe(false);
    eachBad(SessionResponse, session, "locked", ["false", 0, null]);
    eachBad(SessionResponse, session, "expires_at", ["2026-12-10", "2026-12-10T10:00:00+07:00", 0]);
    expect(ok(SessionResponse, { ...session, csrf_token: "c".repeat(64) })).toBe(false);
  });
});

describe("API keys", () => {
  const AGENT_SCOPES = ["actions:write", "actions:read", "receipts:read"];
  const HUMAN_SCOPES = [
    "actions:read",
    "receipts:read",
    "approvals:decide",
    "policies:write",
    "kill_switch:write",
  ];
  const agentKey = {
    id: ID,
    prefix: "lr_live_ab12cd34",
    kind: "agent",
    agent_name: "sample-agent",
    scopes: AGENT_SCOPES,
    sandbox: false,
    created_at: T,
    revoked_at: null,
  };
  const humanKey = {
    id: ID2,
    prefix: "lr_test_zzzzzzzz",
    kind: "human",
    user: { id: ID, display_name: "Ada" },
    scopes: HUMAN_SCOPES,
    created_at: T,
    revoked_at: T,
  };
  const secret = (prefix: string) => `${prefix}_${"A".repeat(43)}`;

  it("shows an agent key with its agent and a human key with its user", () => {
    expect(ok(ApiKeyV1, agentKey)).toBe(true);
    expect(ok(ApiKeyV1, humanKey)).toBe(true);
    expect(ok(ApiKeyV1, { ...agentKey, user: humanKey.user })).toBe(false);
    expect(ok(ApiKeyV1, { ...humanKey, agent_name: "sample-agent" })).toBe(false);
    expect(ok(ApiKeyV1, without(agentKey, "agent_name"))).toBe(false);
    expect(ok(ApiKeyV1, without(humanKey, "user"))).toBe(false);
    expect(ok(ApiKeyV1, { ...humanKey, user: { ...humanKey.user, email: "a@b" } })).toBe(false);
  });

  it("never carries a secret or a hash, and names no tenant", () => {
    for (const field of [
      "key",
      "secret",
      "secret_hash",
      "hash",
      "org_id",
      "agent_id",
      "user_id",
      "extra",
    ])
      expect(ok(ApiKeyV1, { ...agentKey, [field]: "x" }), field).toBe(false);
  });

  it("holds the scopes fixed by kind, whatever their order", () => {
    expect(ok(ApiKeyV1, { ...agentKey, scopes: [...AGENT_SCOPES].reverse() })).toBe(true);
    expect(ok(ApiKeyV1, { ...humanKey, scopes: [...HUMAN_SCOPES].reverse() })).toBe(true);
    for (const scopes of [
      HUMAN_SCOPES, // a human's scopes on an agent key
      AGENT_SCOPES.slice(1),
      [...AGENT_SCOPES, "approvals:decide"],
      [...AGENT_SCOPES, "actions:read"], // a repeat
      [],
      ["actions:write", "actions:read", "receipts:write"],
      ["actions:write", "actions:write", "actions:read"], // the right count, one scope twice, one missing
      ["actions:write", "actions:read", "actions:read"],
    ])
      expect(ok(ApiKeyV1, { ...agentKey, scopes }), JSON.stringify(scopes)).toBe(false);
    for (const scopes of [
      AGENT_SCOPES,
      HUMAN_SCOPES.slice(0, 4),
      [...HUMAN_SCOPES, "actions:write"],
      [...HUMAN_SCOPES.slice(0, 4), "actions:read"], // the right count, one scope twice, one missing
    ])
      expect(ok(ApiKeyV1, { ...humanKey, scopes }), JSON.stringify(scopes)).toBe(false);
  });

  it("takes a prefix of 8 lower-case characters after lr_live_ or lr_test_", () => {
    for (const good of ["lr_live_ab12cd34", "lr_test_00000000"])
      expect(ok(ApiKeyV1, { ...agentKey, prefix: good }), good).toBe(true);
    eachBad(ApiKeyV1, agentKey, "prefix", [
      "lr_dev_ab12cd34",
      "lr_live_AB12CD34",
      "lr_live_ab12cd3",
      "lr_live_ab12cd345",
      secret("lr_live_ab12cd34"),
      "",
    ]);
  });

  it("states when a key was made and whether it was revoked", () => {
    eachBad(ApiKeyV1, agentKey, "created_at", [null, "2026-12-10", "2026-12-10T10:00:00+07:00"]);
    eachBad(ApiKeyV1, agentKey, "revoked_at", ["", "yesterday", 0]);
    expect(ok(ApiKeyV1, without(agentKey, "revoked_at"))).toBe(false); // null says "live"
    eachBad(ApiKeyV1, agentKey, "id", ["x", 1]);
  });

  it("asks for an agent key by a name, or for a human key with nothing else", () => {
    expect(ok(CreateApiKeyRequest, { kind: "agent", agent_name: "sample-agent" })).toBe(true);
    expect(ok(CreateApiKeyRequest, { kind: "human" })).toBe(true);
    for (const bad of [
      { kind: "agent" },
      { kind: "human", agent_name: "x" },
      { kind: "service" },
      { agent_name: "x" },
      {},
      { kind: "agent", agent_name: "x", scopes: ["actions:read"] }, // scopes are never chosen
      { kind: "human", org_id: ID },
      { kind: "agent", agent_name: "x", org_id: ID },
      { kind: "agent", agent_name: "x", user_id: ID },
    ])
      expect(ok(CreateApiKeyRequest, bad), JSON.stringify(bad)).toBe(false);
    for (const good of ["a", "Sample.Agent_1", "x".repeat(63)])
      expect(ok(CreateApiKeyRequest, { kind: "agent", agent_name: good }), good).toBe(true);
    for (const bad of ["", "-a", ".a", "a b", "a/b", "x".repeat(64), "é", "a\n", 1])
      expect(ok(CreateApiKeyRequest, { kind: "agent", agent_name: bad }), JSON.stringify(bad)).toBe(
        false,
      );
  });

  it("shows the secret once, and it belongs to the key it came with", () => {
    const created = { ...agentKey, key: secret("lr_live_ab12cd34") };
    expect(ok(CreateApiKeyResponse, created)).toBe(true);
    expect(
      ok(CreateApiKeyResponse, { ...humanKey, revoked_at: null, key: secret("lr_test_zzzzzzzz") }),
    ).toBe(true);
    expect(ok(CreateApiKeyResponse, agentKey)).toBe(false);
    expect(ok(CreateApiKeyResponse, { ...created, key: secret("lr_live_zzzzzzzz") })).toBe(false); // another key's secret
    expect(ok(CreateApiKeyResponse, { ...created, key: secret("lr_test_ab12cd34") })).toBe(false);
    const createdHuman = { ...humanKey, revoked_at: null, key: secret("lr_test_zzzzzzzz") };
    expect(ok(CreateApiKeyResponse, { ...createdHuman, key: secret("lr_test_yyyyyyyy") })).toBe(
      false,
    );
    for (const response of [created, createdHuman])
      for (const field of ["extra", "org_id", "secret_hash"])
        expect(
          ok(CreateApiKeyResponse, { ...response, [field]: "x" }),
          `${response.kind} ${field}`,
        ).toBe(false);
    // the scopes of the created key are the scopes of its kind too
    expect(ok(CreateApiKeyResponse, { ...created, scopes: HUMAN_SCOPES })).toBe(false);
    for (const scopes of [
      ["actions:write", "actions:write", "actions:read"],
      ["actions:write", "actions:read"],
    ])
      expect(ok(CreateApiKeyResponse, { ...created, scopes }), JSON.stringify(scopes)).toBe(false);
    for (const scopes of [[...HUMAN_SCOPES.slice(0, 4), "actions:read"], HUMAN_SCOPES.slice(0, 4)])
      expect(ok(CreateApiKeyResponse, { ...createdHuman, scopes }), JSON.stringify(scopes)).toBe(
        false,
      );
    expect(ok(CreateApiKeyResponse, { ...createdHuman, scopes: AGENT_SCOPES })).toBe(false);
    eachBad(CreateApiKeyResponse, created, "key", [
      "lr_live_ab12cd34",
      `lr_live_ab12cd34_${"A".repeat(42)}`,
      `lr_live_ab12cd34_${"A".repeat(44)}`,
      `lr_live_ab12cd34_${"A".repeat(42)}=`,
      `lr_live_ab12cd34_${"A".repeat(42)} `,
      1,
    ]);
  });

  it("ends a secret in a character that 32 bytes can end in, and shows a new key as live", () => {
    const created = { ...agentKey, key: secret("lr_live_ab12cd34") };
    const withLast = (last: string) => `lr_live_ab12cd34_${"A".repeat(42)}${last}`;
    for (const last of "AEIMQUYcgkosw048".split(""))
      expect(ok(CreateApiKeyResponse, { ...created, key: withLast(last) }), last).toBe(true);
    for (const last of ["B", "F", "Z", "a", "9", "_", "-"])
      expect(ok(CreateApiKeyResponse, { ...created, key: withLast(last) }), last).toBe(false);
    // a key that was just made has not been revoked
    expect(ok(CreateApiKeyResponse, { ...created, revoked_at: T })).toBe(false);
    expect(ok(CreateApiKeyResponse, { ...created, revoked_at: undefined })).toBe(false);
    const createdHuman = { ...humanKey, key: secret("lr_test_zzzzzzzz") }; // revoked_at: T
    expect(ok(CreateApiKeyResponse, createdHuman)).toBe(false);
    expect(ok(CreateApiKeyResponse, { ...createdHuman, revoked_at: null })).toBe(true);
  });

  it("pages the list of keys like every list: revoked keys stay on it", () => {
    expect(ok(ListApiKeysQuery, {})).toBe(true);
    expect(ok(ListApiKeysQuery, { limit: "100", cursor: "abc_-123" })).toBe(true);
    for (const bad of [
      { limit: "0" },
      { limit: "101" },
      { limit: "010" },
      { limit: 10 },
      { cursor: "" },
      { cursor: "a b" },
      { cursor: "a".repeat(513) },
      { org_id: ID },
      { extra: "1" },
    ])
      expect(ok(ListApiKeysQuery, bad), JSON.stringify(bad)).toBe(false);
    expect(ok(ListApiKeysResponse, { data: [agentKey], next_cursor: "abc" })).toBe(true);
    expect(ok(ListApiKeysResponse, { data: [agentKey] })).toBe(false); // null says "last page"
    expect(ok(ListApiKeysResponse, { data: [agentKey], next_cursor: "a b" })).toBe(false);
    expect(ok(ListApiKeysResponse, { data: [agentKey], next_cursor: "" })).toBe(false);
    expect(ok(ListApiKeysResponse, { data: [], next_cursor: null, org_id: ID })).toBe(false);
  });

  it("lists the keys of the org, none with a secret", () => {
    expect(ok(ListApiKeysResponse, { data: [agentKey, humanKey], next_cursor: null })).toBe(true);
    expect(ok(ListApiKeysResponse, { data: [], next_cursor: null })).toBe(true);
    expect(
      ok(ListApiKeysResponse, {
        data: [{ ...agentKey, key: secret("lr_live_ab12cd34") }],
        next_cursor: null,
      }),
    ).toBe(false);
    expect(ok(ListApiKeysResponse, [agentKey])).toBe(false);
  });
});

describe("usage", () => {
  const usage = {
    plan: "free",
    day: "2026-12-10",
    actions: { limit: 100, used: 7, remaining: 93, resets_at: "2026-12-11T00:00:00Z" },
  };
  const withActions = (over: object) => ({ ...usage, actions: { ...usage.actions, ...over } });

  it("counts actions today and says when the count resets", () => {
    expect(ok(UsageResponse, usage)).toBe(true);
    expect(ok(UsageResponse, withActions({ used: 100, remaining: 0 }))).toBe(true);
    expect(ok(UsageResponse, withActions({ limit: 0, used: 0, remaining: 0 }))).toBe(true);
    expect(ok(UsageResponse, withActions({ resets_at: "2026-12-11T00:00:00.000Z" }))).toBe(true);
  });

  it("holds counts as plain non-negative integers, never money", () => {
    for (const field of ["limit", "used", "remaining"])
      for (const bad of ["7", -1, 1.5, null, Number.MAX_SAFE_INTEGER + 1])
        expect(ok(UsageResponse, withActions({ [field]: bad })), `${field} ${String(bad)}`).toBe(
          false,
        );
    // each of these satisfies "remaining is what is left", so only the kind of number refuses it
    for (const [limit, used, remaining] of [
      [5, -1, 6],
      [-1, 0, 0],
      [1.5, 0, 1.5],
      [100, 0.5, 99.5],
      [Number.MAX_SAFE_INTEGER + 1, 0, Number.MAX_SAFE_INTEGER + 1],
    ])
      expect(
        ok(UsageResponse, withActions({ limit, used, remaining })),
        `${String(limit)} ${String(used)}`,
      ).toBe(false);
    expect(
      ok(
        UsageResponse,
        withActions({
          limit: Number.MAX_SAFE_INTEGER,
          used: 0,
          remaining: Number.MAX_SAFE_INTEGER,
        }),
      ),
    ).toBe(true);
    for (const field of ["amount_micros", "cost", "extra"])
      expect(ok(UsageResponse, withActions({ [field]: "1" })), field).toBe(false);
  });

  it("has remaining equal to what is left of the limit, and none below zero", () => {
    expect(ok(UsageResponse, withActions({ remaining: 92 }))).toBe(false);
    expect(ok(UsageResponse, withActions({ remaining: 94 }))).toBe(false);
    expect(ok(UsageResponse, withActions({ used: 120, remaining: 0 }))).toBe(true); // over the limit, nothing left
    expect(ok(UsageResponse, withActions({ used: 120, remaining: 1 }))).toBe(false);
  });

  it("names a real UTC day and resets at the next midnight", () => {
    // 30 February rolls over to 2 March in a date parser: only the shape of the day refuses it
    expect(
      ok(UsageResponse, {
        ...usage,
        day: "2026-02-30",
        actions: { ...usage.actions, resets_at: "2026-03-03T00:00:00Z" },
      }),
    ).toBe(false);
    for (const bad of [
      "2026-12-1",
      "2026-13-01",
      "2026-02-30",
      "2026-12-10T00:00:00Z",
      "20261210",
      "",
      20261210,
    ])
      expect(ok(UsageResponse, { ...usage, day: bad }), String(bad)).toBe(false);
    expect(
      ok(UsageResponse, {
        ...usage,
        day: "2028-02-29",
        actions: { ...usage.actions, resets_at: "2028-03-01T00:00:00Z" },
      }),
    ).toBe(true);
    expect(
      ok(UsageResponse, {
        ...usage,
        day: "2026-12-31",
        actions: { ...usage.actions, resets_at: "2027-01-01T00:00:00Z" },
      }),
    ).toBe(true);
    for (const resets_at of [
      "2026-12-10T00:00:00Z",
      "2026-12-11T00:00:01Z",
      "2026-12-12T00:00:00Z",
      "2026-12-11T00:00:00+07:00",
      "2026-12-11",
    ])
      expect(ok(UsageResponse, withActions({ resets_at })), resets_at).toBe(false);
  });

  it("names the plan as an open label, today `free`, and is strict", () => {
    // a paid plan after the beta is a new value, not a new contract (spec §1.9: open sets)
    for (const good of ["free", "pro", "team_2"])
      expect(ok(UsageResponse, { ...usage, plan: good }), good).toBe(true);
    for (const bad of ["FREE", "", "1pro", "a b", "x".repeat(65), null, 1])
      expect(ok(UsageResponse, { ...usage, plan: bad }), String(bad)).toBe(false);
    for (const field of ["plan", "day", "actions"])
      expect(ok(UsageResponse, without(usage, field)), field).toBe(false);
    for (const field of ["org_id", "extra"])
      expect(ok(UsageResponse, { ...usage, [field]: ID }), field).toBe(false);
  });
});

describe("publication", () => {
  const published = { action_id: ID, public: true, public_id: PUBLIC_ID, occurred_at: T };
  const withdrawn = { action_id: ID, public: false, public_id: null, occurred_at: T };

  it("asks to publish or to withdraw, and names nothing else", () => {
    expect(ok(PublicationRequest, { public: true })).toBe(true);
    expect(ok(PublicationRequest, { public: false })).toBe(true);
    for (const bad of [
      {},
      { public: "true" },
      { public: 1 },
      { public: null },
      { public: true, public_id: PUBLIC_ID },
      { public: true, org_id: ID },
    ])
      expect(ok(PublicationRequest, bad), JSON.stringify(bad)).toBe(false);
  });

  it("has a public id exactly while the receipt is public", () => {
    expect(ok(PublicationResponse, published)).toBe(true);
    expect(ok(PublicationResponse, withdrawn)).toBe(true);
    expect(ok(PublicationResponse, { ...published, public_id: null })).toBe(false);
    expect(ok(PublicationResponse, { ...withdrawn, public_id: PUBLIC_ID })).toBe(false);
    expect(ok(PublicationResponse, without(published, "public_id"))).toBe(false);
  });

  it("takes a public id as the 22 characters of 128 random bits in base64url", () => {
    for (const good of [
      "A".repeat(21) + "A",
      "A".repeat(21) + "Q",
      "A".repeat(21) + "g",
      "A".repeat(21) + "w",
      "-_".repeat(10) + "-A",
    ])
      expect(ok(PublicationResponse, { ...published, public_id: good }), good).toBe(true);
    // the last character carries 2 bits only: any other spelling is not what a 16-byte value encodes to
    for (const bad of [
      "A".repeat(21) + "B",
      "A".repeat(21) + "z",
      "A".repeat(21),
      "A".repeat(23) + "Q",
      "A".repeat(20) + "=Q",
      "A".repeat(21) + "Q\n",
      "",
      "+" + "A".repeat(20) + "Q",
    ])
      expect(ok(PublicationResponse, { ...published, public_id: bad }), JSON.stringify(bad)).toBe(
        false,
      );
  });

  it("is strict, and the time is a UTC instant", () => {
    for (const field of ["action_id", "public", "public_id", "occurred_at"])
      expect(ok(PublicationResponse, without(published, field)), field).toBe(false);
    for (const field of ["org_id", "actor_user_id", "extra"])
      expect(ok(PublicationResponse, { ...published, [field]: ID }), field).toBe(false);
    eachBad(PublicationResponse, published, "occurred_at", [
      "2026-12-10",
      "2026-12-10T10:00:00+07:00",
      null,
    ]);
    eachBad(PublicationResponse, published, "action_id", ["x", 1]);
  });
});

describe("the public receipt of a generic action", () => {
  const receipt = {
    schema: "levyrail.public_receipt.v1",
    action_id: ID,
    type: "http.request",
    snapshot: { hash: "a".repeat(64) },
    target: { host: "api.example.com" },
    verification: { checks: [{ check: "http_check", result: "pass", checked_at: T }] },
  };

  it("is an allowlist: the fields of §6.6 and nothing else", () => {
    expect(ok(PublicReceiptV1, receipt)).toBe(true);
    for (const field of ["schema", "action_id", "type", "snapshot", "verification"])
      expect(ok(PublicReceiptV1, without(receipt, field)), field).toBe(false);
    // never: tenant, user, agent or key ids, payload, cost, policy, request headers, credentials
    for (const field of [
      "org_id",
      "client_id",
      "agent_id",
      "user_id",
      "key_id",
      "payload",
      "cost",
      "policy",
      "headers",
      "credential",
      "execution",
      "authorization",
      "evidence",
      "extra",
    ])
      expect(ok(PublicReceiptV1, { ...receipt, [field]: {} }), field).toBe(false);
    expect(
      ok(PublicReceiptV1, { ...receipt, snapshot: { hash: "a".repeat(64), payload: "x" } }),
    ).toBe(false);
  });

  it("has a target only when the adapter names a host", () => {
    expect(ok(PublicReceiptV1, without(receipt, "target"))).toBe(true);
    for (const target of [
      {}, // no host is "no target", never an empty one
      { host: "api.example.com", url: "https://api.example.com/x" },
      { host: "https://api.example.com" },
      { host: "API.example.com" },
      { host: "a b" },
      { host: "" },
      { host: "api.example.com/x" },
      { host: "user@api.example.com" },
      { host: "api.example.com:8443" },
      { host: "x".repeat(254) },
      { host: "a.".repeat(130) + "com" },
      null,
    ])
      expect(ok(PublicReceiptV1, { ...receipt, target }), JSON.stringify(target)).toBe(false);
    // 253 characters is the longest name; a label has 63 at most
    const labels = (n: number) => Array.from({ length: n }, () => "a").join(".");
    expect(ok(PublicReceiptV1, { ...receipt, target: { host: labels(127) } })).toBe(true); // 253
    expect(ok(PublicReceiptV1, { ...receipt, target: { host: `${labels(126)}.bb` } })).toBe(false); // 254
    expect(ok(PublicReceiptV1, { ...receipt, target: { host: `${"a".repeat(63)}.com` } })).toBe(
      true,
    );
    expect(ok(PublicReceiptV1, { ...receipt, target: { host: `${"a".repeat(64)}.com` } })).toBe(
      false,
    );
    for (const host of ["-a.com", "a-.com", "a..com", ".com", "com."])
      expect(ok(PublicReceiptV1, { ...receipt, target: { host } }), host).toBe(false);
    for (const host of [
      "example.com",
      "a.b.c.d.example.co.uk",
      "93.184.216.34",
      "xn--bcher-kva.de",
      "8.8.8.8",
      "1.0.0.1",
    ])
      expect(ok(PublicReceiptV1, { ...receipt, target: { host } }), host).toBe(true);
  });

  it("never names a host that is not on the public internet, or one a URL parser reads as another", () => {
    const refused = [
      "localhost",
      "intranet",
      "printer", // a single label is never public
      "a.intranet",
      "foo.localhost",
      "printer.lan",
      "host.local",
      "metadata.google.internal",
      "svc.cluster.local",
      "a.corp",
      "a.home",
      "a.localdomain",
      "a.test",
      "a.invalid",
      "a.example",
      // addresses, and the spellings a URL parser turns into one
      "127.0.0.1",
      "0.0.0.0",
      "10.0.0.5",
      "100.64.0.1",
      "100.127.255.255",
      "169.254.169.254",
      "172.16.0.1",
      "172.31.255.255",
      "192.0.0.1",
      "192.0.2.1",
      "192.168.1.1",
      "198.18.0.1",
      "198.19.255.255",
      "198.51.100.7",
      "203.0.113.9",
      "224.0.0.1",
      "255.255.255.255",
      "256.1.1.1",
      "8.8.8.256",
      "1.256.1.1",
      "1.2.3",
      "2130706433",
      "0x7f.0.0.1",
      "127.1",
      "010.0.0.1",
      "01.2.3.4",
      "example.123",
      "a.0x1f",
      "2001:db8::1",
      "[2001:db8::1]",
    ];
    for (const host of refused)
      expect(ok(PublicReceiptV1, { ...receipt, target: { host } }), host).toBe(false);
    // the ranges end where they should
    for (const host of [
      "9.255.255.255",
      "11.0.0.1",
      "100.63.255.255",
      "100.128.0.1",
      "126.255.255.255",
      "128.0.0.1",
      "169.253.1.1",
      "169.255.1.1",
      "172.15.255.255",
      "172.32.0.1",
      "192.0.1.1",
      "192.0.3.1",
      "192.167.1.1",
      "192.169.1.1",
      "198.17.255.255",
      "198.20.0.1",
      "198.51.99.1",
      "198.51.101.1",
      "203.0.112.1",
      "203.0.114.1",
      "223.255.255.254",
      "a.b.nonlocal",
      "a.homepage",
    ])
      expect(ok(PublicReceiptV1, { ...receipt, target: { host } }), host).toBe(true);
    // a very long run of labels is a failed parse, not a thrown error
    const long = `${`${"a".repeat(62)}.`.repeat(100_000)}-`;
    expect(() => PublicReceiptV1.safeParse({ ...receipt, target: { host: long } })).not.toThrow();
    expect(ok(PublicReceiptV1, { ...receipt, target: { host: long } })).toBe(false);
  });

  it("shows passing public checks only", () => {
    const checks = (list: object[]) => ({ ...receipt, verification: { checks: list } });
    const pass = { check: "http_check", result: "pass", checked_at: T };
    // a receipt that rests on no passing check is not publishable (ADR-005 §2.11)
    expect(ok(PublicReceiptV1, checks([]))).toBe(false);
    expect(ok(PublicReceiptV1, checks([pass]))).toBe(true);
    expect(ok(PublicReceiptV1, checks(Array.from({ length: 50 }, () => pass)))).toBe(true);
    expect(ok(PublicReceiptV1, checks([pass, { ...pass, check: "content_hash" }]))).toBe(true);
    for (const bad of [
      { ...pass, result: "fail" },
      { ...pass, result: "unknown" },
      { ...pass, result: "PASS" },
      { ...pass, evidence: {} },
      { ...pass, address_class: "public" },
      without(pass, "checked_at"),
      { ...pass, check: "Http Check" },
      { ...pass, checked_at: "2026-12-10" },
    ])
      expect(ok(PublicReceiptV1, checks([bad])), JSON.stringify(bad)).toBe(false);
    expect(
      ok(PublicReceiptV1, { ...receipt, verification: { checks: [pass], state: "VERIFIED" } }),
    ).toBe(false);
    expect(ok(PublicReceiptV1, checks(Array.from({ length: 51 }, () => pass)))).toBe(false);
  });

  it("names its schema, the type of the action and a snapshot hash", () => {
    eachBad(PublicReceiptV1, receipt, "schema", [
      "levyrail.receipt.v1",
      "levyrail.public_receipt.v2",
      "",
    ]);
    eachBad(PublicReceiptV1, receipt, "type", ["", "HTTP.request", "http", 1]);
    eachBad(PublicReceiptV1, receipt, "action_id", ["x", 1]);
    expect(ok(PublicReceiptV1, { ...receipt, snapshot: { hash: "A".repeat(64) } })).toBe(false);
    expect(ok(PublicReceiptV1, { ...receipt, snapshot: { hash: "a".repeat(63) } })).toBe(false);
    expect(ok(PublicReceiptV1, { ...receipt, snapshot: {} })).toBe(false);
  });
});

// #441: a user with no name is shown as null, by every answer that names a user (before the freeze:
// narrowing a nullable to a string is allowed after it, the reverse is not).
describe("a user without a display name", () => {
  const user = { id: ID, display_name: null, email: "ada@example.com" };
  const org = { id: ID2, name: "Ada's workspace" };

  it("is a null in the session and in the verify answer, never an empty string or a missing field", () => {
    expect(ok(SessionResponse, { user, org, expires_at: T, locked: false })).toBe(true);
    expect(ok(VerifyResponse, { user, org, csrf_token: "c".repeat(64), expires_at: T })).toBe(true);
    expect(
      ok(SessionResponse, {
        user: without(user, "display_name"),
        org,
        expires_at: T,
        locked: false,
      }),
    ).toBe(false);
  });

  it("is a null in a human key", () => {
    const key = {
      id: ID2,
      prefix: "lr_test_zzzzzzzz",
      kind: "human",
      user: { id: ID, display_name: null },
      scopes: [
        "actions:read",
        "receipts:read",
        "approvals:decide",
        "policies:write",
        "kill_switch:write",
      ],
      created_at: T,
      revoked_at: null,
    };
    expect(ok(ApiKeyV1, key)).toBe(true);
  });
});
