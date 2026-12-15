// Signed receipts, ADR-018 §4, §5, §7 and §9 item 1 (docs/api-spec-v1.md §6.6d): `signatures[]`
// and `unsigned_reason` on both receipts, and the JWKS of `GET /.well-known/levyrail-receipt-keys.json`.
// All `planned`: a receipt served before signing has neither field. The private receipt under test is
// one the mock answers, so it is a whole, valid receipt.
import {
  ActionReceiptV1,
  PublicReceiptV1,
  ReceiptKeysResponse,
  ReceiptSignatures,
} from "@levyrail/contracts/api";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadDoc, loadSpec, specTable } from "./doc.js";
import { MockLevyrail, mockKey } from "./mock/server.js";

const ok = (schema: { safeParse(v: unknown): { success: boolean } }, v: unknown): boolean =>
  schema.safeParse(v).success;
const without = (o: Record<string, unknown>, key: string) =>
  Object.fromEntries(Object.entries(o).filter(([k]) => k !== key));

const B = (n: number, c = "A") => c.repeat(n);
const JWS = `${B(86, "e")}.${B(200, "e")}.${B(86, "s")}`;
const sig = (receipt_version: number, signed_at: string, kid = "lr-202612-1a2b3c4d") => ({
  receipt_version,
  kid,
  jws: JWS,
  signed_at,
});
const T1 = "2026-12-16T14:00:00.000Z";
const T2 = "2026-12-16T15:00:00.000Z";
const signed = {
  signatures: [sig(2, T1), sig(2, T2, "lr-202701-00000002"), sig(1, T1)],
  unsigned_reason: null,
};

const publicReceipt = {
  schema: "levyrail.public_receipt.v1",
  action_id: "01900000-0000-7000-8000-000000000001",
  type: "http.request",
  snapshot: { hash: "a".repeat(64) },
  target: { host: "api.example.com" },
  verification: {
    checks: [{ check: "http_check", result: "pass", checked_at: "2026-12-10T10:00:00Z" }],
  },
};

const key = {
  kty: "OKP",
  crv: "Ed25519",
  alg: "EdDSA",
  use: "sig",
  kid: "lr-202612-1a2b3c4d",
  x: "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo",
  status: "active",
  created_at: "2026-12-15T10:00:00.000Z",
  activated_at: "2026-12-16T10:00:00.000Z",
  retired_at: null,
  revoked_at: null,
  untrusted_from: null,
};
const jwks = { issuer: "https://api.levyrail.com", keys: [key] };

let mock: MockLevyrail;
let receipt: Record<string, unknown>;
beforeAll(async () => {
  mock = new MockLevyrail();
  const url = await mock.start();
  const headers = {
    Authorization: `Bearer ${mockKey("agent", 1)}`,
    "Content-Type": "application/json",
  };
  const proposed = await fetch(`${url}/v1/actions`, {
    method: "POST",
    headers: { ...headers, "Idempotency-Key": '"signed-receipt-1"' },
    body: JSON.stringify({
      type: "http.request",
      payload: { method: "POST", url: "https://api.example.com/v1/orders", summary: "s" },
      estimate: { amount_micros: "250000", currency: "USD" },
      expires_at: new Date(Date.now() + 86_400_000).toISOString(),
    }),
  });
  expect(proposed.status).toBe(201);
  const { action_id: id } = (await proposed.json()) as { action_id: string };
  const got = await fetch(`${url}/v1/actions/${id}/receipt`, { headers });
  expect(got.status).toBe(200);
  receipt = (await got.json()) as Record<string, unknown>;
});
afterAll(async () => {
  await mock.stop();
});

describe("signatures[] and unsigned_reason on both receipts", () => {
  it("are absent before signing runs, and then served together", () => {
    expect(receipt).not.toHaveProperty("signatures");
    expect(ok(ActionReceiptV1, receipt)).toBe(true);
    expect(ok(PublicReceiptV1, publicReceipt)).toBe(true);
    for (const [schema, r] of [
      [ActionReceiptV1, receipt],
      [PublicReceiptV1, publicReceipt],
    ] as const) {
      expect(ok(schema, { ...r, ...signed })).toBe(true);
      expect(ok(schema, { ...r, signatures: [], unsigned_reason: "not_signed_yet" })).toBe(true);
      // one without the other
      expect(ok(schema, { ...r, signatures: [] })).toBe(false);
      expect(ok(schema, { ...r, unsigned_reason: "not_signed_yet" })).toBe(false);
      expect(ok(schema, { ...r, unsigned_reason: null })).toBe(false);
    }
  });

  it("signatures: [] always says why", () => {
    for (const r of [receipt, publicReceipt]) {
      const schema = r === receipt ? ActionReceiptV1 : PublicReceiptV1;
      expect(ok(schema, { ...r, signatures: [], unsigned_reason: null })).toBe(false);
      // ADR-018 §4 as amended by #1388 (PR #1390): an older signed version beside unsigned current content.
      expect(ok(schema, { ...r, ...signed, unsigned_reason: "not_signed_yet" })).toBe(true);
      expect(ok(schema, { ...r, ...signed, unsigned_reason: "held_for_review" })).toBe(true);
      for (const reason of ["held_for_review", "before_signing_started", "not_signed_yet"])
        expect(ok(schema, { ...r, signatures: [], unsigned_reason: reason }), reason).toBe(true);
      for (const bad of ["invalid", "unsigned", "", 0])
        expect(ok(schema, { ...r, signatures: [], unsigned_reason: bad }), String(bad)).toBe(false);
    }
    // a sandbox action is never public
    expect(ok(ActionReceiptV1, { ...receipt, signatures: [], unsigned_reason: "sandbox" })).toBe(
      true,
    );
    expect(
      ok(PublicReceiptV1, { ...publicReceipt, signatures: [], unsigned_reason: "sandbox" }),
    ).toBe(false);
  });

  it("an older signed version may sit beside unsigned current content (ADR-018 §4, #1388)", () => {
    for (const r of [receipt, publicReceipt]) {
      const schema = r === receipt ? ActionReceiptV1 : PublicReceiptV1;
      for (const reason of [null, "not_signed_yet", "held_for_review"])
        expect(ok(schema, { ...r, ...signed, unsigned_reason: reason }), String(reason)).toBe(true);
      // these describe an action never signed
      for (const reason of ["before_signing_started", "sandbox"])
        expect(ok(schema, { ...r, ...signed, unsigned_reason: reason }), reason).toBe(false);
    }
  });

  it("orders entries newest version first, then oldest signed_at first", () => {
    expect(ok(ReceiptSignatures, signed.signatures)).toBe(true);
    expect(ok(ReceiptSignatures, [sig(1, T1), sig(2, T1)])).toBe(false);
    expect(ok(ReceiptSignatures, [sig(2, T2), sig(2, T1)])).toBe(false);
    expect(ok(ReceiptSignatures, [sig(3, T2), sig(1, T1)])).toBe(true);
    expect(ok(ReceiptSignatures, [])).toBe(true);
    // the same time twice keeps either order
    expect(ok(ReceiptSignatures, [sig(1, T1, "lr-202612-00000001"), sig(1, T1)])).toBe(true);
  });

  it("signs a version once with a key (ADR-018a §2.4)", () => {
    expect(ok(ReceiptSignatures, [sig(1, T1), sig(1, T2)])).toBe(false);
    expect(ok(ReceiptSignatures, [sig(1, T1), sig(1, T2, "lr-202612-00000001")])).toBe(true);
  });

  it("an entry is exactly receipt_version, kid, jws and signed_at", () => {
    const one = sig(1, T1);
    expect(ok(ReceiptSignatures, [one])).toBe(true);
    for (const k of Object.keys(one))
      expect(ok(ReceiptSignatures, [without(one, k)]), k).toBe(false);
    for (const extra of ["payload", "alg", "org_id", "verified"])
      expect(ok(ReceiptSignatures, [{ ...one, [extra]: "x" }]), extra).toBe(false);
    for (const v of [0, -1, 1.5, "1"])
      expect(ok(ReceiptSignatures, [{ ...one, receipt_version: v }]), String(v)).toBe(false);
    for (const kid of ["lr-202613-1a2b3c4d", "lr-202612-1A2B3C4D", "lr-2026-1a2b3c4d", "k1"])
      expect(ok(ReceiptSignatures, [{ ...one, kid }]), kid).toBe(false);
    for (const jws of [
      `${B(10)}.${B(10)}`,
      `${B(10)}.${B(10)}.${B(10)}.${B(10)}`,
      `${B(10)}..${B(10)}`,
      `${B(10)}.${B(10)}=.${B(10)}`,
      `${B(95)}.${B(21847)}.${B(86)}`,
    ])
      expect(ok(ReceiptSignatures, [{ ...one, jws }]), jws.slice(0, 40)).toBe(false);
    expect(ok(ReceiptSignatures, [{ ...one, signed_at: "2026-12-16" }])).toBe(false);
    // the longest JWS of a 16 KiB payload: 95 + 1 + 21 846 + 1 + 86 characters
    expect(ok(ReceiptSignatures, [{ ...one, jws: `${B(95)}.${B(21846)}.${B(86)}` }])).toBe(true);
  });
});

describe("ReceiptKeysResponse", () => {
  it("is a JWKS of public Ed25519 keys and nothing else", () => {
    expect(ReceiptKeysResponse.safeParse(jwks).error).toBeUndefined();
    expect(ok(ReceiptKeysResponse, { ...jwks, keys: [] })).toBe(true);
    // never a private member
    expect(ok(ReceiptKeysResponse, { ...jwks, keys: [{ ...key, d: key.x }] })).toBe(false);
    for (const [k, v] of [
      ["kty", "EC"],
      ["crv", "X25519"],
      ["alg", "ES256"],
      ["use", "enc"],
      ["x", key.x.slice(1)],
      ["x", `${key.x.slice(0, 42)}B`],
    ] as const)
      expect(ok(ReceiptKeysResponse, { ...jwks, keys: [{ ...key, [k]: v }] }), `${k}=${v}`).toBe(
        false,
      );
    for (const k of Object.keys(key))
      expect(ok(ReceiptKeysResponse, { ...jwks, keys: [without(key, k)] }), k).toBe(false);
    expect(ok(ReceiptKeysResponse, { ...jwks, keys: [key, key] })).toBe(false);
  });

  it("derives status from the times, and a future activated_at is allowed", () => {
    const at = "2026-12-20T00:00:00.000Z";
    const cases = [
      [{ retired_at: at }, "retired"],
      [{ revoked_at: at, untrusted_from: at }, "revoked"],
      [{ retired_at: at, revoked_at: at, untrusted_from: at }, "revoked"],
    ] as const;
    for (const [times, status] of cases) {
      expect(ok(ReceiptKeysResponse, { ...jwks, keys: [{ ...key, ...times, status }] })).toBe(true);
      expect(
        ok(ReceiptKeysResponse, { ...jwks, keys: [{ ...key, ...times, status: "active" }] }),
      ).toBe(false);
    }
    expect(ok(ReceiptKeysResponse, { ...jwks, keys: [{ ...key, status: "retired" }] })).toBe(false);
    const future = { ...key, activated_at: "2099-01-01T00:00:00.000Z" };
    expect(ok(ReceiptKeysResponse, { ...jwks, keys: [future] })).toBe(true);
  });

  it("carries untrusted_from exactly on a revoked key, between created_at and revoked_at (ADR-023 §4.3)", () => {
    const revoked = { ...key, status: "revoked", revoked_at: "2026-12-20T00:00:00.000Z" };
    const keys = (k: object) => ({ ...jwks, keys: [k] });
    for (const t of [key.created_at, "2026-12-18T12:00:00.000Z", revoked.revoked_at])
      expect(ok(ReceiptKeysResponse, keys({ ...revoked, untrusted_from: t })), t).toBe(true);
    // missing on a revoked key, set on one that is not, outside the window, absent as a member
    expect(ok(ReceiptKeysResponse, keys({ ...revoked, untrusted_from: null }))).toBe(false);
    expect(ok(ReceiptKeysResponse, keys({ ...key, untrusted_from: key.created_at }))).toBe(false);
    for (const t of ["2026-12-14T00:00:00.000Z", "2026-12-21T00:00:00.000Z"])
      expect(ok(ReceiptKeysResponse, keys({ ...revoked, untrusted_from: t })), t).toBe(false);
    expect(ok(ReceiptKeysResponse, keys(without(key, "untrusted_from")))).toBe(false);
  });

  it("names an https origin with no path or trailing slash as the issuer", () => {
    for (const issuer of [
      "https://api.levyrail.com/",
      "https://api.levyrail.com/v1",
      "http://api.levyrail.com",
      "https://API.levyrail.com",
      "api.levyrail.com",
      "https://a..levyrail.com",
      "https://api-.levyrail.com",
      "https://-api.levyrail.com",
      "http://example.com",
      "http://localhost/",
      "http://10.0.0.1",
    ])
      expect(ok(ReceiptKeysResponse, { ...jwks, issuer }), issuer).toBe(false);
    // a development deployment may name localhost over http, as the database admits
    for (const issuer of [
      "https://staging-api.levyrail.com",
      "https://localhost:8443",
      "http://localhost:3000",
      "http://127.0.0.1:8787",
    ])
      expect(ok(ReceiptKeysResponse, { ...jwks, issuer }), issuer).toBe(true);
    expect(ok(ReceiptKeysResponse, without(jwks, "issuer"))).toBe(false);
  });
});

describe("the OpenAPI document and spec §6.6d", () => {
  it("lists the JWKS route as implemented, with no credential, a 300-second public cache and an open status", () => {
    const op = loadDoc().paths["/.well-known/levyrail-receipt-keys.json"]?.get as
      (Record<string, unknown> & { responses: Record<string, unknown> }) | undefined;
    expect(op?.["operationId"]).toBe("getReceiptKeys");
    expect(op?.["x-levyrail-status"]).toBe("implemented");
    expect(op?.["x-levyrail-audience"]).toBeUndefined();
    expect(op?.["security"]).toEqual([]);
    const ok200 = JSON.stringify(op?.responses["200"]);
    expect(ok200).toContain('"#/components/schemas/ReceiptKeysResponse"');
    expect(ok200).toContain('"const":"public, max-age=300"');
    const schemas = (loadDoc().components as { schemas: Record<string, unknown> }).schemas;
    const keys = JSON.stringify(schemas["ReceiptKeysResponse"]);
    expect(keys).toContain('"status":{"type":"string","x-levyrail-open-set":true}');
  });

  it("puts signatures[] on both receipts as one named component", () => {
    const schemas = (
      loadDoc().components as {
        schemas: Record<string, { properties?: Record<string, unknown>; required?: string[] }>;
      }
    ).schemas;
    for (const name of ["ActionReceiptV1", "PublicReceiptV1"]) {
      const s = schemas[name];
      expect(JSON.stringify(s?.properties?.["signatures"]), name).toContain(
        '"#/components/schemas/ReceiptSignature"',
      );
      // an open set: the string branch has no enum (spec §1.9)
      expect(JSON.stringify(s?.properties?.["unsigned_reason"]), name).toBe(
        '{"anyOf":[{"type":"string","x-levyrail-open-set":true},{"type":"null"}]}',
      );
      // planned: not required until the routes serve it
      expect(s?.required ?? [], name).not.toContain("signatures");
    }
  });

  it("the spec's examples match the contract, and its table names every unsigned reason", () => {
    const spec = loadSpec();
    const section = spec.slice(spec.indexOf("### 6.6d "), spec.indexOf("### 6.7 "));
    const [fields, keys] = [...section.matchAll(/```json\n([\s\S]*?)\n```/g)].map((m): unknown =>
      JSON.parse(m[1] ?? ""),
    );
    expect(ok(ActionReceiptV1, { ...receipt, ...(fields as object) })).toBe(true);
    expect(ok(PublicReceiptV1, { ...publicReceipt, ...(fields as object) })).toBe(true);
    expect(ReceiptKeysResponse.safeParse(keys).error).toBeUndefined();
    const flat = section.replace(/\s+/g, " ");
    for (const reason of ["sandbox", "held_for_review", "before_signing_started", "not_signed_yet"])
      expect(flat).toContain(`| \`${reason}\``);
    for (const s of [
      '`{"alg":"EdDSA","kid":"<kid>","typ":"levyrail-receipt+jws"}`',
      "`Cache-Control: public, max-age=300`",
      "never a private member (`d`)",
      "It is not `VERIFIED` (rule 6)",
    ])
      expect(flat, s).toContain(s);
    const index = specTable(spec, "## 2. Endpoint index").find((r) =>
      r[0]?.includes("GET /.well-known/levyrail-receipt-keys.json"),
    );
    expect(index?.slice(1, 4)).toEqual(["none", "–", "`implemented`"]);
  });
});
