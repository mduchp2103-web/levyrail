// LEV-014: docs/api-spec-v1.md and apps/api/openapi.json must say the same thing, and both must
// say what the code does. Neither wins silently (spec header).
import { PROBLEMS } from "@levyrail/contracts";
import { API_KEY_SCOPES } from "@levyrail/db";
import { describe, expect, it } from "vitest";
import { LEGACY_TAX_PATHS, loadDoc, loadSpec, operations, specTable } from "./doc.js";

const doc = loadDoc();
const spec = loadSpec();
const key = (method: string, path: string) => `${method} ${path}`;

interface IndexRow {
  readonly ops: string[];
  readonly status: string;
  readonly scopes: string[];
}

/** Rows of the §2 endpoint index; rows that name no `METHOD /path` (grouped rows) are skipped. */
const index: IndexRow[] = specTable(spec, "## 2. Endpoint index").flatMap((cells) => {
  const ops = [...(cells[0] ?? "").matchAll(/`(GET|POST|PUT|PATCH|DELETE) (\/\S*?)`/g)].map((m) =>
    key(m[1] ?? "", m[2] ?? ""),
  );
  const status = /^`(implemented|planned|internal)`$/.exec(cells[3] ?? "")?.[1];
  const scopes = [...(cells[2] ?? "").matchAll(/`([a-z]+:[a-z]+)`/g)].map((m) => m[1] ?? "");
  return ops.length > 0 && status !== undefined ? [{ ops, status, scopes }] : [];
});

describe("docs/api-spec-v1.md §2 endpoint index", () => {
  const documented = (statuses: string[]) =>
    new Set(index.filter((r) => statuses.includes(r.status)).flatMap((r) => r.ops));
  const live = operations(doc, { legacy: false });

  it("lists every endpoint of the OpenAPI document and no other, with the status the document marks", () => {
    const listed = documented(["implemented", "planned", "internal"]);
    const inDoc = new Set(live.map((o) => key(o.method, o.path)));
    // /health is in the index but is outside /v1 and so is in the document too.
    expect([...listed].sort()).toEqual([...inDoc].sort());
    for (const { method, path, op } of live) {
      const rows = index.filter((r) => r.ops.includes(key(method, path)));
      const marked = (op as { "x-levyrail-status"?: string })["x-levyrail-status"];
      expect(
        rows.map((r) => r.status),
        `${method} ${path} is marked ${String(marked)}`,
      ).toContain(marked);
    }
  });

  it("does not list a legacy tax route", () => {
    for (const row of index)
      for (const op of row.ops)
        for (const legacy of LEGACY_TAX_PATHS) expect(op).not.toContain(` ${legacy}`);
  });

  it("names, for each endpoint with a single scope, a scope the document secures it with", () => {
    for (const row of index)
      for (const op of row.ops) {
        const [method, path] = op.split(" ");
        const found = live.find((o) => o.method === method && o.path === path);
        const secured = (found?.op.security ?? []).flatMap((s) => s.apiKey ?? []);
        for (const scope of row.scopes) expect(secured, op).toContain(scope);
      }
  });

  it("gives a path only once per method (no ambiguous row)", () => {
    const statusOf = new Map<string, Set<string>>();
    for (const row of index)
      for (const op of row.ops) statusOf.set(op, (statusOf.get(op) ?? new Set()).add(row.status));
    // `POST /v1/actions` is the one route that is both internal (managed body) and planned
    // (delegated body); see §4.1. Anything else listed twice is a mistake.
    for (const [op, set] of statusOf)
      if (op !== "POST /v1/actions") expect([...set], op).toHaveLength(1);
  });
});

describe("docs/api-spec-v1.md §1.3 scopes and §1.7 problem codes", () => {
  it("only names scopes the code knows", () => {
    const rows = specTable(spec, "### 1.3 Scopes").slice(1);
    expect(rows.length).toBeGreaterThan(0);
    for (const cells of rows) {
      const scope = /^`([a-z]+:[a-z]+)`$/.exec(cells[0] ?? "")?.[1];
      expect(API_KEY_SCOPES as readonly string[], cells[0]).toContain(scope);
    }
  });

  it("states each problem code with the status and retryability of PROBLEMS", () => {
    const rows = specTable(spec, "### 1.7 Errors").slice(1);
    expect(rows.length).toBeGreaterThan(10);
    for (const cells of rows) {
      const code = /^`([a-z_]+)`$/.exec(cells[0] ?? "")?.[1] ?? "";
      const def = (PROBLEMS as Record<string, { status: number; retryable: boolean } | undefined>)[
        code
      ];
      expect(def, `unknown problem code ${code}`).toBeDefined();
      expect(Number(cells[1]), code).toBe(def?.status);
      expect(cells[2], code).toBe(def?.retryable === true ? "yes" : "no");
    }
  });
});
