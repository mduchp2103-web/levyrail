// ADR-014 §2.6: `sandbox` on the receipt and on the preview row. Always present on
// `ActionReceiptV1` and `PolicyPreviewRow`; never on the public receipt, which a sandbox action
// does not have. The receipt under test is one the mock answers, so it is a whole, valid receipt.
import {
  ActionReceiptV1,
  ActionStatusV1,
  PolicyPreviewRow,
  PublicReceiptV1,
} from "@levyrail/contracts/api";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadDoc } from "./doc.js";
import { MockLevyrail, mockKey } from "./mock/server.js";

const ID = "018f2b1c-0000-7000-8000-000000000001";
const T = "2026-12-09T10:00:00.000Z";
const HASH = "a".repeat(64);
const without = (o: Record<string, unknown>, key: string) =>
  Object.fromEntries(Object.entries(o).filter(([k]) => k !== key));
const ok = (schema: { safeParse(v: unknown): { success: boolean } }, v: unknown): boolean =>
  schema.safeParse(v).success;

let mock: MockLevyrail;
let receipt: Record<string, unknown>;
let status: Record<string, unknown>;
beforeAll(async () => {
  mock = new MockLevyrail();
  const url = await mock.start();
  const headers = {
    Authorization: `Bearer ${mockKey("agent", 1)}`,
    "Content-Type": "application/json",
  };
  const proposed = await fetch(`${url}/v1/actions`, {
    method: "POST",
    headers: { ...headers, "Idempotency-Key": '"sandbox-field-1"' },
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
  const read = await fetch(`${url}/v1/actions/${id}`, { headers });
  expect(read.status).toBe(200);
  status = (await read.json()) as Record<string, unknown>;
});
afterAll(async () => {
  await mock.stop();
});

describe("ActionReceiptV1.sandbox", () => {
  it("is a boolean that is always there: true and false pass, absent or another type fails", () => {
    expect(receipt.sandbox).toBe(false);
    expect(ok(ActionReceiptV1, receipt)).toBe(true);
    expect(ok(ActionReceiptV1, { ...receipt, sandbox: true })).toBe(true);
    expect(ok(ActionReceiptV1, without(receipt, "sandbox"))).toBe(false);
    for (const bad of [null, "false", 0, "true"])
      expect(ok(ActionReceiptV1, { ...receipt, sandbox: bad })).toBe(false);
  });

  it("is required in the OpenAPI document too", () => {
    interface Schema {
      required?: string[];
      properties?: Record<string, { type?: string; items?: Schema }>;
    }
    const schemas = (loadDoc().components as { schemas: Record<string, Schema | undefined> })
      .schemas;
    const row = schemas.PolicyPreviewResponse?.properties?.data?.items;
    for (const [name, schema] of [
      ["ActionReceiptV1", schemas.ActionReceiptV1],
      ["PolicyPreviewResponse.data[]", row],
    ] as const) {
      expect(schema?.required, name).toContain("sandbox");
      expect(schema?.properties?.sandbox?.type, name).toBe("boolean");
    }
    const pub = Object.keys(schemas.PublicReceiptV1?.properties ?? {});
    expect(pub).toContain("action_id");
    expect(pub).not.toContain("sandbox");
  });
});

describe("PolicyPreviewRow.sandbox", () => {
  const row = {
    action_id: ID,
    type: "http.request",
    created_at: T,
    sandbox: true,
    decision_then: "ALLOW",
    decision_draft: "REQUIRE_APPROVAL",
    matched_rule_ids: ["big-spend"],
  };
  it("is a boolean that is always there", () => {
    expect(ok(PolicyPreviewRow, row)).toBe(true);
    expect(ok(PolicyPreviewRow, { ...row, sandbox: false })).toBe(true);
    expect(ok(PolicyPreviewRow, without(row, "sandbox"))).toBe(false);
    expect(ok(PolicyPreviewRow, { ...row, sandbox: "true" })).toBe(false);
  });
});

describe("PublicReceiptV1", () => {
  const pub = {
    schema: "levyrail.public_receipt.v1",
    action_id: ID,
    type: "http.request",
    snapshot: { hash: HASH },
    verification: { checks: [{ check: "http_check", result: "pass", checked_at: T }] },
  };
  it("has no `sandbox` member: a sandbox receipt is never public", () => {
    expect(ok(PublicReceiptV1, pub)).toBe(true);
    expect(ok(PublicReceiptV1, { ...pub, sandbox: false })).toBe(false);
    expect(ok(PublicReceiptV1, { ...pub, sandbox: true })).toBe(false);
  });
});

describe("ActionStatusV1.sandbox", () => {
  it("is a boolean that is always there: true and false pass, absent or another type fails", () => {
    expect(status.sandbox).toBe(false);
    expect(ok(ActionStatusV1, status)).toBe(true);
    expect(ok(ActionStatusV1, { ...status, sandbox: true })).toBe(true);
    expect(ok(ActionStatusV1, without(status, "sandbox"))).toBe(false);
    for (const bad of [null, "false", 0, "true"])
      expect(ok(ActionStatusV1, { ...status, sandbox: bad })).toBe(false);
  });

  it("is required in the OpenAPI document, on the status and so on every row of the list", () => {
    interface Schema {
      required?: string[];
      properties?: Record<string, { type?: string; $ref?: string; items?: { $ref?: string } }>;
    }
    const schemas = (loadDoc().components as { schemas: Record<string, Schema | undefined> })
      .schemas;
    expect(schemas.ActionStatusV1?.required).toContain("sandbox");
    expect(schemas.ActionStatusV1?.properties?.sandbox?.type).toBe("boolean");
    expect(JSON.stringify(schemas.ListActionsResponse?.properties?.data)).toContain(
      "#/components/schemas/ActionStatusV1",
    );
  });
});
