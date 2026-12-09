// A wallet-limit save names the version it was made from (ADR-009a §2.1, §2.2; docs/api-spec-v1.md
// §4.14; issue #1075): `WalletLimit` carries `version`, an integer ≥ 1, and the `PUT` body carries a
// required `if_version`, an integer ≥ 1 or `null` (create only). Both are in the checked-in OpenAPI
// document as required, so a generated client cannot leave them out.
import { describe, expect, it } from "vitest";
import {
  SetWalletLimitRequest,
  WalletLimit,
  WalletLimitList,
} from "../../packages/contracts/src/api/index.js";
import { loadDoc, loadSpec } from "./doc.js";

const ok = (schema: { safeParse(v: unknown): { success: boolean } }, v: unknown): boolean =>
  schema.safeParse(v).success;

const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const WALLET = "0x1111111111111111111111111111111111111111";
const PAY_TO = "0x2222222222222222222222222222222222222222";
const INT4_MAX = 2147483647;

const save = {
  network: "eip155:8453",
  asset: USDC,
  wallet: WALLET,
  max_per_payment: "5000000",
  max_per_day: "20000000",
  max_per_month: null,
  allowed_recipients: [PAY_TO],
  if_version: 3,
};
const withoutField = (o: object, field: string) =>
  Object.fromEntries(Object.entries(o).filter(([k]) => k !== field));
const row = {
  ...withoutField(save, "if_version"),
  totals: { held_today: "0", spent_today: "0", held_this_month: "0", spent_this_month: "0" },
  updated_at: "2026-12-10T10:00:00Z",
  version: 4,
};

describe("the version of a wallet limit (ADR-009a §2.1)", () => {
  it("is required in every row, an integer of at least 1", () => {
    expect(ok(WalletLimit, row)).toBe(true);
    expect(ok(WalletLimit, { ...row, version: 1 })).toBe(true);
    expect(ok(WalletLimit, { ...row, version: INT4_MAX })).toBe(true);
    expect(ok(WalletLimit, withoutField(row, "version"))).toBe(false);
    for (const bad of [0, -1, 1.5, "4", null, true, INT4_MAX + 1])
      expect(ok(WalletLimit, { ...row, version: bad }), JSON.stringify(bad)).toBe(false);
    expect(ok(WalletLimitList, { data: [row], more: false })).toBe(true);
    expect(ok(WalletLimitList, { data: [withoutField(row, "version")], more: false })).toBe(false);
  });
  it("is an answer field only: a row does not carry `if_version`", () => {
    expect(ok(WalletLimit, { ...row, if_version: 4 })).toBe(false);
  });
});

describe("the version a save is made from (ADR-009a §2.2)", () => {
  it("is required: an integer of at least 1 replaces, null creates", () => {
    expect(ok(SetWalletLimitRequest, save)).toBe(true);
    expect(ok(SetWalletLimitRequest, { ...save, if_version: 1 })).toBe(true);
    expect(ok(SetWalletLimitRequest, { ...save, if_version: null })).toBe(true);
    expect(ok(SetWalletLimitRequest, { ...save, if_version: INT4_MAX })).toBe(true);
    expect(ok(SetWalletLimitRequest, withoutField(save, "if_version"))).toBe(false);
    expect(ok(SetWalletLimitRequest, { ...save, if_version: undefined })).toBe(false);
  });
  it("is never 0, a negative, a fraction, a string, a boolean or past a 32-bit integer", () => {
    for (const bad of [0, -1, 1.5, "3", "", true, false, [], {}, INT4_MAX + 1])
      expect(ok(SetWalletLimitRequest, { ...save, if_version: bad }), JSON.stringify(bad)).toBe(
        false,
      );
  });
  it("is not spelled as the answer's field", () => {
    expect(ok(SetWalletLimitRequest, { ...withoutField(save, "if_version"), version: 3 })).toBe(
      false,
    );
  });
});

describe("the OpenAPI document and the spec say the same (ADR-009a, spec §4.14)", () => {
  const schemas = loadDoc().components.schemas;
  type Obj = { required?: string[]; properties?: Record<string, Record<string, unknown>> };
  it("WalletLimit requires `version`, an integer of at least 1", () => {
    const s = schemas.WalletLimit as Obj;
    expect(s.required).toContain("version");
    expect(s.properties?.version).toMatchObject({ type: "integer", minimum: 1 });
  });
  it("SetWalletLimitRequest requires `if_version`, an integer of at least 1 or null", () => {
    const s = schemas.SetWalletLimitRequest as Obj;
    expect(s.required).toContain("if_version");
    expect(JSON.stringify(s.properties?.if_version)).toContain('"integer"');
    expect(JSON.stringify(s.properties?.if_version)).toContain('"minimum":1');
    expect(JSON.stringify(s.properties?.if_version)).toMatch(/null/);
  });
  it("§4.14 no longer calls the version planned", () => {
    const section = loadSpec().split("### 4.14")[1]?.split("### 4.15")[0] ?? "";
    const items = section.split("\n- ").filter((item) => item.includes("if_version"));
    expect(items.length).toBeGreaterThan(0);
    for (const item of items) expect(item).not.toContain("`planned`");
  });
});
