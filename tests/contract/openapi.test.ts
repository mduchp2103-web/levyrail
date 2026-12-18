// LEV-014: invariants of the public OpenAPI document that every SDK generator relies on.
import { describe, expect, it } from "vitest";
import { type Schema, loadDoc, operations, reachableSchemas, refsIn } from "./doc.js";

const doc = loadDoc();
const v1 = operations(doc, { legacy: false });
const schemaOf = (name: string): unknown => doc.components.schemas[name];

/** Every `[name, schema]` property declared anywhere under `node`. */
function properties(node: unknown, out: [string, Schema][] = []): [string, Schema][] {
  if (Array.isArray(node)) for (const n of node) properties(n, out);
  else if (typeof node === "object" && node !== null) {
    const props = (node as { properties?: unknown }).properties;
    if (typeof props === "object" && props !== null)
      for (const [name, s] of Object.entries(props)) out.push([name, s as Schema]);
    for (const v of Object.values(node)) properties(v, out);
  }
  return out;
}

describe("the OpenAPI document", () => {
  it("is OpenAPI 3.1 with a bearer security scheme", () => {
    expect(doc.openapi).toMatch(/^3\.1\./);
    expect(doc.components.securitySchemes).toHaveProperty("apiKey");
  });

  it("resolves every $ref to a component schema", () => {
    for (const ref of refsIn(doc)) {
      const name = /^#\/components\/schemas\/(.+)$/.exec(ref)?.[1];
      expect(name, `unsupported $ref ${ref}`).toBeDefined();
      expect(doc.components.schemas, `dangling $ref ${ref}`).toHaveProperty(name ?? "");
    }
  });

  it("gives every operation a unique camelCase operationId", () => {
    const ids = operations(doc, { legacy: true }).map((o) => o.op.operationId);
    for (const id of ids) expect(id).toMatch(/^[a-z][A-Za-z0-9]*$/);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("documents 401 and 403 on every secured v1 operation, and only as problem+json", () => {
    for (const { method, path, op } of v1) {
      const where = `${method} ${path}`;
      if ((op.security ?? []).length > 0)
        for (const status of ["401", "403"])
          expect(op.responses, `${where} documents ${status}`).toHaveProperty(status);
      for (const [status, res] of Object.entries(op.responses ?? {}))
        if (Number(status) >= 400)
          expect(res.content, `${where} ${status}`).toEqual({
            "application/problem+json": { schema: { $ref: "#/components/schemas/Problem" } },
          });
    }
  });

  it("holds every amount as an integer string, never a JSON number (CLAUDE.md rule 1)", () => {
    const MONEY_NAME = /(amount|price|cost|total|balance|spent|held|reserved|remaining)$/;
    // The canonical spellings the schemas use (spec §1.5): a request amount has at most 30 digits,
    // an answer has no digit bound, and only an overdrawn `available_micros` can be negative.
    const CANONICAL = new Set([
      "^(0|[1-9][0-9]{0,29})$",
      "^(0|[1-9][0-9]*)$",
      "^(0|-?[1-9][0-9]*)$",
      "^-?[0-9]+$", // the managed demo's receipt, which is not v1
    ]);
    // Counts of actions (ADR-005 §2.10) are plain integers and never money.
    const COUNTS = new Set(["UsageResponse.remaining"]);
    for (const name of reachableSchemas(
      doc,
      v1.map((o) => o.op),
    ))
      for (const [prop, s] of properties(schemaOf(name))) {
        const where = `${name}.${prop}`;
        if (prop.endsWith("_micros")) {
          expect(s.type, where).toBe("string");
          expect(CANONICAL, where).toContain(s.pattern);
        } else if (MONEY_NAME.test(prop) && !COUNTS.has(where))
          expect(["number", "integer"], where).not.toContain(s.type);
      }
  });

  it("marks every operation with the status of the spec: implemented, planned or internal", () => {
    for (const { method, path, op } of v1)
      expect(["implemented", "planned", "internal"], `${method} ${path}`).toContain(
        (op as { "x-levyrail-status"?: string })["x-levyrail-status"],
      );
  });

  it("opens the response objects and keeps the open sets plain strings (spec §1.9)", () => {
    const responses = reachableSchemas(
      doc,
      v1.flatMap((o) => Object.entries(o.op.responses ?? {}).filter(([s]) => s.startsWith("2"))),
    );
    // only the v1 schemas: the managed demo's are strict on purpose
    const V1 = /(V1|BudgetStatus|PolicyVersion|ListActionsResponse|Response)$/;
    const open = (node: unknown, where: string): void => {
      if (Array.isArray(node)) {
        for (const n of node) open(n, where);
        return;
      }
      if (typeof node !== "object" || node === null) return;
      const s = node as Schema;
      expect(s.additionalProperties, `${where} must not set additionalProperties:false`).not.toBe(
        false,
      );
      for (const [k, v] of Object.entries(s)) {
        if (k === "properties" && typeof v === "object" && v !== null)
          for (const [p, ps] of Object.entries(v))
            if (["code", "kind", "basis", "check", "type"].includes(p) && typeof ps === "object")
              expect(ps, `${where}.${p} is an open set`).not.toHaveProperty("enum");
        open(v, where);
      }
    };
    for (const name of responses)
      if (
        V1.test(name) &&
        !/^(OpenWorkflowRequest|ProposeActionRequest|CancelActionRequest|DecisionRequest)/.test(
          name,
        )
      )
        open(schemaOf(name), name);
  });

  it("rejects unknown fields in every request body (strict objects)", () => {
    const strict = (node: unknown, where: string): void => {
      if (Array.isArray(node)) {
        for (const n of node) strict(n, where);
        return;
      }
      if (typeof node !== "object" || node === null) return;
      const s = node as Schema;
      if (s.type === "object" && s.properties !== undefined)
        expect(s.additionalProperties, `${where} must set additionalProperties:false`).toBe(false);
      for (const v of Object.values(s)) strict(v, where);
    };
    const request = reachableSchemas(
      doc,
      v1.map((o) => o.op.requestBody),
    );
    expect(request.size).toBeGreaterThan(0);
    for (const name of request) strict(schemaOf(name), name);
  });

  it("names no principal in any request body (tenant scope comes from the key)", () => {
    const PRINCIPAL = ["org_id", "client_id", "agent_id", "user_id"];
    // The one exception of spec §1.4 (ADR-005 §12 item 15): the switch names the client it asks
    // for, and the server accepts only one the session's credential already allows. Exactly this
    // field of exactly this body, and the body names nothing else.
    const EXCEPTIONS = new Set([
      "SwitchClientRequest.client_id",
      // ADR-011c §2 item 2: WooCommerce's own field name; it carries the flow's state, never a principal.
      "WoocommerceConnectCallback.user_id",
    ]);
    expect(properties(schemaOf("SwitchClientRequest")).map(([p]) => p)).toEqual(["client_id"]);
    // The exception cannot carry a real id: the field is exactly the state's form.
    expect(schemaOf("WoocommerceConnectCallback")).toMatchObject({
      properties: { user_id: { type: "string", pattern: "^[A-Za-z0-9_-]{43}$" } },
    });
    for (const name of reachableSchemas(
      doc,
      v1.map((o) => o.op.requestBody),
    ))
      for (const [prop] of properties(schemaOf(name)))
        if (!EXCEPTIONS.has(`${name}.${prop}`))
          expect(PRINCIPAL, `request body schema ${name}.${prop}`).not.toContain(prop);
  });
});
