// ADR-006 §2.8 and §5 item 5; docs/lev-013/spec.md §2. Two tenants where an id is involved.
import { createHash } from "node:crypto";
import { cmsPublishSnapshot, jcs } from "@levyrail/contracts";
import { describe, expect, it } from "vitest";
import {
  ACTION_SNAPSHOT_SCHEMA,
  type ActionSnapshotInput,
  type Estimate,
  PayloadError,
  SnapshotError,
  actionSnapshot,
  proposeFingerprint,
} from "../src/index.js";

const ORG_A = "0193a000-0000-7000-8000-00000000000a";
const ORG_B = "0193a000-0000-7000-8000-00000000000b";
const AGENT_A = "0193a000-0000-7000-8000-0000000000a1";
const AGENT_B = "0193a000-0000-7000-8000-0000000000b1";
/** Pinned: a change of the snapshot format or of the normalisation needs a new schema id. */
const KNOWN_HASH = "9c3c7bcdf1665d1cf7146e166936b6fe13805cfd586ef0eaff21c1e7d51d6b90";
const NFC = "café";
const NFD = "café";

const estimate: Estimate = {
  state: "known",
  amount_micros: "250000",
  currency: "USD",
  basis: "customer_estimate",
};
const base = (over: Partial<ActionSnapshotInput> = {}): ActionSnapshotInput => ({
  action_type: "http.request",
  execution_mode: "delegated",
  org_id: ORG_A,
  agent_id: AGENT_A,
  payload_schema: "levyrail.http_request.v1",
  payload: {
    method: "POST",
    url: "https://api.example.com/v1/orders",
    summary: "Create order 1234",
    verification: {
      check: "http_check",
      url: "https://shop.example.com/orders/1234",
      expect: { status: 200 },
    },
  },
  target: { host: "api.example.com", url: "https://api.example.com/v1/orders" },
  estimate,
  expires_at: "2026-12-10T10:00:00.000Z",
  ...over,
});
const hash = (over: Partial<ActionSnapshotInput> = {}) => actionSnapshot(base(over)).hash;
const code = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    if (e instanceof SnapshotError) return `${e.code}:${e.field}`;
    if (e instanceof PayloadError) return `payload:${e.code}`;
    throw e;
  }
  throw new Error("expected an error");
};

describe("actionSnapshot", () => {
  it("known answer: one fixed input gives one fixed canonical form and hash", () => {
    const { snapshot, hash: h } = actionSnapshot(base());
    const canonical =
      '{"action_type":"http.request","agent_id":"0193a000-0000-7000-8000-0000000000a1",' +
      '"client_id":"0193a000-0000-7000-8000-00000000000a",' +
      '"estimate":{"amount_micros":"250000","basis":"customer_estimate","currency":"USD","state":"known"},' +
      '"execution_mode":"delegated","expires_at":"2026-12-10T10:00:00.000Z",' +
      '"org_id":"0193a000-0000-7000-8000-00000000000a",' +
      '"payload":{"method":"POST","summary":"Create order 1234","url":"https://api.example.com/v1/orders",' +
      '"verification":{"check":"http_check","expect":{"status":200},"url":"https://shop.example.com/orders/1234"}},' +
      '"payload_schema":"levyrail.http_request.v1","schema":"levyrail.action.v1",' +
      '"target":{"host":"api.example.com","url":"https://api.example.com/v1/orders"}}';
    expect(jcs(snapshot)).toBe(canonical);
    expect(h).toBe(createHash("sha256").update(canonical, "utf8").digest("hex"));
    expect(h).toBe(KNOWN_HASH);
    expect(snapshot.schema).toBe(ACTION_SNAPSHOT_SCHEMA);
    expect(snapshot.client_id).toBe(snapshot.org_id);
  });

  it("key order and NFC versus NFD give the same hash", () => {
    const a = hash({ payload: { b: NFC, a: { y: 1, x: [NFC] } } });
    const b = hash({ payload: { a: { x: [NFD], y: 1 }, b: NFD } });
    expect(a).toBe(b);
    expect(hash({ payload: { [NFC]: 1 } })).toBe(hash({ payload: { [NFD]: 1 } }));
  });

  it("a changed value, target, estimate, verification check, expiry, tenant, agent, type or mode gives another hash", () => {
    const h0 = hash();
    const p = base().payload as Record<string, unknown>;
    const variants: Partial<ActionSnapshotInput>[] = [
      { payload: { ...p, summary: "Create order 1235" } },
      { payload: { ...p, verification: { check: "http_check", url: "https://shop.example.com/orders/1234", expect: { status: 201 } } } }, // prettier-ignore
      { payload: { method: p.method, url: p.url, summary: p.summary } },
      { target: { host: "api.example.com", url: "https://api.example.com/v1/order" } },
      { target: null },
      { estimate: { ...estimate, amount_micros: "250001" } },
      { estimate: { ...estimate, currency: "EUR" } },
      { estimate: { ...estimate, basis: "server_cap" } },
      { expires_at: "2026-12-10T10:00:00.001Z" },
      { org_id: ORG_B },
      { agent_id: AGENT_B },
      { action_type: "http.send" },
      { payload_schema: "levyrail.http_request.v2" },
    ];
    const hashes = variants.map((v) => hash(v));
    expect(new Set([h0, ...hashes]).size).toBe(variants.length + 1);
    for (const h of hashes) expect(h).toMatch(/^[0-9a-f]{64}$/);
    // Managed mode is another snapshot too (a not_applicable estimate is allowed there).
    const managed = hash({ execution_mode: "managed" });
    expect(managed).not.toBe(h0);
  });

  it("two tenants with the same payload never share a hash", () => {
    expect(hash({ org_id: ORG_A, agent_id: AGENT_A })).not.toBe(
      hash({ org_id: ORG_B, agent_id: AGENT_B }),
    );
  });

  it("the payload rules apply inside the snapshot", () => {
    expect(code(() => hash({ payload: { price: 9.99 } }))).toBe("payload:number_not_integer");
    expect(code(() => hash({ payload: { [NFC]: 1, [NFD]: 2 } }))).toBe("payload:duplicate_key");
    expect(code(() => hash({ payload: [] }))).toBe("payload:not_json");
  });

  it("money is an integer string in the bigint range, never a number", () => {
    const amount = (amount_micros: unknown) =>
      code(() => hash({ estimate: { ...estimate, amount_micros } as Estimate }));
    expect(hash({ estimate: { ...estimate, amount_micros: "0" } })).toMatch(/^[0-9a-f]{64}$/);
    expect(hash({ estimate: { ...estimate, amount_micros: "9223372036854775807" } })).toMatch(
      /^[0-9a-f]{64}$/,
    );
    for (const bad of [
      250000,
      "250000.0",
      "1e6",
      "-1",
      "+1",
      "01",
      "",
      " 1",
      "9223372036854775808",
      "12345678901234567890",
      null,
    ])
      expect(amount(bad)).toBe("invalid_estimate:estimate.amount_micros");
    expect(code(() => hash({ estimate: { ...estimate, currency: "usd" } }))).toBe(
      "invalid_estimate:estimate.currency",
    );
    expect(
      code(() => hash({ estimate: { ...estimate, basis: "guess" } as unknown as Estimate })),
    ).toBe("invalid_estimate:estimate.basis");
    expect(code(() => hash({ estimate: { state: "pending" } as unknown as Estimate }))).toBe(
      "invalid_estimate:estimate.state",
    );
  });

  it("an estimate carries only its own fields into the hash", () => {
    const extra = { ...estimate, note: "ignored", injected: true } as unknown as Estimate;
    expect(hash({ estimate: extra })).toBe(hash());
  });

  it("a delegated action needs a known estimate; a managed one may have none", () => {
    const none: Estimate = { state: "not_applicable", note: "no_per_publish_fee" };
    expect(code(() => hash({ estimate: none }))).toBe("estimate_required:estimate");
    expect(hash({ execution_mode: "managed", estimate: none })).toMatch(/^[0-9a-f]{64}$/);
    expect(
      code(() =>
        hash({ execution_mode: "managed", estimate: { state: "not_applicable", note: " " } }),
      ),
    ).toBe("invalid_estimate:estimate.note");
  });

  it("refuses a type outside the format, an unknown mode and empty fields", () => {
    for (const t of ["Publish", "cms.", "a.b.c", ".x", "cms.Publish", ""])
      expect(code(() => hash({ action_type: t }))).toBe("invalid_action_type:action_type");
    expect(code(() => hash({ execution_mode: "auto" as never }))).toBe(
      "invalid_field:execution_mode",
    );
    expect(code(() => hash({ org_id: "" }))).toBe("invalid_field:org_id");
    expect(code(() => hash({ payload_schema: "" }))).toBe("invalid_field:payload_schema");
    expect(code(() => hash({ target: { host: "", url: "https://x.example/" } }))).toBe(
      "invalid_field:target.host",
    );
  });

  it("levyrail.cms_publish.v1 is untouched by this package", () => {
    const { snapshot } = cmsPublishSnapshot({
      org_id: ORG_A,
      agent_id: AGENT_A,
      site_id: "s",
      post_id: "1",
      draft_version: "v1",
      title: "t",
      content: "c",
      expires_at: "2026-12-10T10:00:00.000Z",
    });
    expect(snapshot.schema).toBe("levyrail.cms_publish.v1");
  });
});

describe("proposeFingerprint", () => {
  const fp = (over: Record<string, unknown> = {}) =>
    proposeFingerprint({
      type: "http.request",
      execution_mode: "delegated",
      payload: { b: NFC, a: 1 },
      estimate: { amount_micros: "250000", currency: "USD" },
      ...over,
    });

  it("is the same for key order and NFC/NFD, and has no id or time in it", () => {
    expect(fp()).toBe(fp({ payload: { a: 1, b: NFD } }));
    expect(fp()).toBe(fp({ estimate: { currency: "USD", amount_micros: "250000" } }));
    expect(fp()).toMatch(/^[0-9a-f]{64}$/);
  });

  it("changes with the type, the mode, the payload and the estimate", () => {
    const all = [
      fp(),
      fp({ type: "custom.request" }),
      fp({ execution_mode: "managed" }),
      fp({ payload: { a: 2, b: NFC } }),
      fp({ estimate: { amount_micros: "250001", currency: "USD" } }),
      fp({ estimate: null }),
    ];
    expect(new Set(all).size).toBe(all.length);
  });

  it("refuses a payload that breaks the rules instead of fingerprinting it", () => {
    expect(() => fp({ payload: { a: 1.5 } })).toThrow(PayloadError);
    expect(() => fp({ estimate: { amount_micros: 1.5 } })).toThrow(PayloadError);
  });
});
