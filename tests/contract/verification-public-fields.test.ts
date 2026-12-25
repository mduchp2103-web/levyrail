// ADR-032 §3.6a, spec §4.20 and §6.6k: the owner's read of a verification gains `public` and
// `public_id`, both or neither, the id set exactly when public. POST's answers have neither.
import { describe, expect, it } from "vitest";
import * as api from "../../packages/contracts/src/api/index.js";
import { loadDoc } from "./doc.js";

type Obj = Record<string, unknown>;
const PUBLIC_ID = "abcdefghijklmnopqrstuA";

const record = (extra: Obj = {}): Obj => ({
  verification_id: "0190a7c2-2222-7000-8000-000000000001",
  state: "done",
  type: "notion.create_page",
  provider: "notion",
  account: "0190a7c2-2222-7000-8000-0000000000aa",
  object_id: "3f1c0d6e9a2b4c7d8e5f1a2b3c4d5e6f",
  since: "2026-12-23T09:00:00.000Z",
  since_by: "caller",
  tier: "lite",
  verdict: "VERIFIED",
  code: null,
  failed: null,
  counts: { properties_checked: 1 },
  matched_by: "reported",
  duplicate_of: null,
  rechecks_of: null,
  external: null,
  cost: { state: "known", amount_micros: "0" },
  signature: { kid: "lr-2026-12", jws: "a.b.c" },
  created_at: "2026-12-23T09:00:02.000Z",
  decided_at: "2026-12-23T09:00:03.000Z",
  ...extra,
});
const ok = (v: Obj) => api.VerificationV1.safeParse(v).success;

describe("public and public_id on a verification (ADR-032 §3.6a)", () => {
  it("accepts neither (POST's answers), public with its id, and not public with null", () => {
    expect(ok(record())).toBe(true);
    expect(ok(record({ public: true, public_id: PUBLIC_ID }))).toBe(true);
    expect(ok(record({ public: false, public_id: null }))).toBe(true);
  });

  it("refuses one without the other", () => {
    expect(ok(record({ public: false }))).toBe(false);
    expect(ok(record({ public_id: null }))).toBe(false);
    expect(ok(record({ public_id: PUBLIC_ID }))).toBe(false);
  });

  it("sets the id exactly when public", () => {
    expect(ok(record({ public: true, public_id: null }))).toBe(false);
    expect(ok(record({ public: false, public_id: PUBLIC_ID }))).toBe(false);
  });

  it("refuses an id that is not a public id", () => {
    for (const id of [
      "",
      "short",
      "abcdefghijklmnopqrstuB",
      `${PUBLIC_ID}x`,
      "abcdefghijklmnopqrst+A",
    ])
      expect(ok(record({ public: true, public_id: id })), id).toBe(false);
  });

  it("is in the OpenAPI answer of the verification, optional, the id nullable", () => {
    const doc = loadDoc() as unknown as {
      components: { schemas: Record<string, { properties?: Obj; required?: string[] }> };
    };
    const v = doc.components.schemas["VerificationV1"];
    expect(v?.properties).toHaveProperty("public");
    expect(v?.properties).toHaveProperty("public_id");
    expect(v?.required ?? []).not.toContain("public");
    expect(v?.required ?? []).not.toContain("public_id");
    const id = JSON.stringify(v?.properties?.["public_id"]);
    expect(id).toContain('"null"');
    expect(id).toContain("[AQgw]");
  });
});
