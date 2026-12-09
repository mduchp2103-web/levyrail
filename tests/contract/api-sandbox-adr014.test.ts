// ADR-014 (sandbox keys), the contract half that can ship before the code that fills it: the two
// problem codes, the optional `sandbox: true` of a new agent key, the errors the operations name,
// the public receipt that stays without a flag, and §4.16 of the spec. Every negative case changes
// one part of a valid example, so it can only fail for the reason its name gives.
import { readFileSync } from "node:fs";
import { CreateApiKeyRequest, PublicReceiptV1 } from "../../packages/contracts/src/api/index.js";
import { PROBLEMS, Problem, problem } from "../../packages/contracts/src/problem.js";
import { describe, expect, it } from "vitest";
import { loadDoc, loadSpec } from "./doc.js";

type Obj = Record<string, unknown>;
interface Parser {
  safeParse(value: unknown): { success: boolean };
}
const ok = (schema: Parser, value: unknown) => schema.safeParse(value).success;
const doc = loadDoc();
const spec = loadSpec();
const schemas = doc.components.schemas as Record<string, Obj>;
const opById = (id: string): Obj => {
  for (const item of Object.values(doc.paths))
    for (const op of Object.values(item)) if (op.operationId === id) return op as Obj;
  throw new Error(`no operation ${id}`);
};
const answer = (id: string, status: string): string =>
  String(((opById(id).responses as Record<string, Obj>)[status] ?? {}).description);
const table = PROBLEMS as Record<string, { status: number; retryable: boolean } | undefined>;

describe("the problem codes of ADR-014", () => {
  it("are in PROBLEMS: an unsupported type is 422, a sandbox receipt made public is 409, neither retryable", () => {
    expect(table.sandbox_type_unsupported).toMatchObject({ status: 422, retryable: false });
    expect(table.sandbox_receipt_not_public).toMatchObject({ status: 409, retryable: false });
  });

  it("build a valid problem body", () => {
    for (const code of ["sandbox_type_unsupported", "sandbox_receipt_not_public"] as const)
      expect(Problem.safeParse(problem(code)).success, code).toBe(true);
  });

  it("are in the generated JSON schema of a problem", () => {
    const text = readFileSync(
      new URL("../../packages/contracts/schemas/problem.json", import.meta.url),
      "utf8",
    );
    expect(text).toContain('"sandbox_type_unsupported"');
    expect(text).toContain('"sandbox_receipt_not_public"');
  });

  it("are named by the operations that answer them", () => {
    expect(answer("proposeAction", "422")).toContain("sandbox_type_unsupported");
    expect(answer("setActionPublication", "409")).toContain("sandbox_receipt_not_public");
  });
});

describe("a sandbox key is asked for once, when an agent key is made (ADR-014 §2.1)", () => {
  const agent = { kind: "agent", agent_name: "sample-agent" };

  it("takes an optional `sandbox: true` on an agent key", () => {
    expect(ok(CreateApiKeyRequest, agent)).toBe(true);
    expect(ok(CreateApiKeyRequest, { ...agent, sandbox: true })).toBe(true);
  });

  it("refuses it on a human key, and refuses anything but `true`", () => {
    expect(ok(CreateApiKeyRequest, { kind: "human", sandbox: true })).toBe(false);
    for (const sandbox of [false, "true", 1, null])
      expect(ok(CreateApiKeyRequest, { ...agent, sandbox }), JSON.stringify(sandbox)).toBe(false);
  });

  it("is optional in the document, on the agent variant only", () => {
    const [agentVariant, humanVariant] = (schemas.CreateApiKeyRequest as { oneOf: Obj[] }).oneOf;
    expect((agentVariant?.properties as Obj).sandbox).toEqual({ type: "boolean", const: true });
    expect(agentVariant?.required).not.toContain("sandbox");
    expect(humanVariant?.properties as Obj).not.toHaveProperty("sandbox");
  });
});

describe("a public receipt is always of a real action (ADR-014 §2.6)", () => {
  const publicReceipt = {
    schema: "levyrail.public_receipt.v1",
    action_id: "01900000-0000-7000-8000-000000000000",
    type: "http.request",
    snapshot: { hash: "a".repeat(64) },
    verification: {
      checks: [{ check: "http_check", result: "pass", checked_at: "2026-12-10T10:00:00Z" }],
    },
  };

  it("has no `sandbox` field, in the schema or in the document", () => {
    expect(ok(PublicReceiptV1, publicReceipt)).toBe(true);
    for (const sandbox of [true, false])
      expect(ok(PublicReceiptV1, { ...publicReceipt, sandbox }), String(sandbox)).toBe(false);
    expect(schemas.PublicReceiptV1?.properties as Obj).not.toHaveProperty("sandbox");
  });
});

describe("§4.16 of the spec", () => {
  const section = spec.slice(
    spec.indexOf("### 4.16 "),
    spec.indexOf("\n## ", spec.indexOf("### 4.16 ")),
  );
  const rows = [...section.matchAll(/^\| `([a-z_]+)` *\| (\d{3}) +\| (yes|no) +\|/gm)].map((m) => ({
    code: m[1] as string,
    status: Number(m[2]),
    retryable: m[3] === "yes",
  }));

  it("cites ADR-014 and lists its two codes with the status and retry flag of PROBLEMS", () => {
    expect(section).toContain("ADR-014");
    expect(rows.map((r) => r.code)).toEqual([
      "sandbox_type_unsupported",
      "sandbox_receipt_not_public",
    ]);
    for (const r of rows)
      expect(
        { status: table[r.code]?.status, retryable: table[r.code]?.retryable },
        r.code,
      ).toEqual({
        status: r.status,
        retryable: r.retryable,
      });
  });

  it("says that `sandbox` in a propose body stays an unknown field, and that the public receipt has none", () => {
    expect(section).toMatch(/`sandbox` in a request body[^.]*`400/);
    expect(section).toMatch(/`PublicReceiptV1`[^.]*no `sandbox`/);
  });
});
