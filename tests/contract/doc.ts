// Support for the contract tests (LEV-014): the checked-in OpenAPI document and
// docs/api-spec-v1.md, read the way an SDK generator and a human reader read them.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = (p: string) => fileURLToPath(new URL(`../../${p}`, import.meta.url));

export type Schema = Record<string, unknown>;
export interface Operation {
  operationId?: string;
  security?: Record<string, string[]>[];
  parameters?: Record<string, unknown>[];
  requestBody?: { required?: boolean; content?: Record<string, { schema?: Schema }> };
  responses?: Record<string, { content?: Record<string, { schema?: Schema }> }>;
}
export interface OpenApiDoc {
  openapi: string;
  paths: Record<string, Record<string, Operation>>;
  components: { schemas: Record<string, Schema>; securitySchemes?: Record<string, unknown> };
}

const METHODS = ["get", "post", "put", "patch", "delete"] as const;

/**
 * Tax-era routes that still exist on `main` until LEV-005a removes them. They are not part of
 * v1 (docs/api-spec-v1.md §4.5). This list only excludes; it never requires a route to exist.
 */
export const LEGACY_TAX_PATHS: readonly string[] = [
  "/v1/quotes",
  "/v1/quotes/{id}/bind",
  "/.well-known/levyrail-jwks.json",
  "/v1/receipts/{id}",
  "/v1/connectors/x402/webhooks",
  "/v1/connectors/generic/events",
];

export const loadDoc = (): OpenApiDoc =>
  JSON.parse(readFileSync(root("apps/api/openapi.json"), "utf8")) as OpenApiDoc;

export const loadSpec = (): string => readFileSync(root("docs/api-spec-v1.md"), "utf8");

export interface Op {
  readonly method: string;
  readonly path: string;
  readonly op: Operation;
}

/** Every operation of the document, optionally without the legacy tax paths. */
export function operations(doc: OpenApiDoc, opts: { legacy: boolean }): Op[] {
  return Object.entries(doc.paths)
    .filter(([path]) => opts.legacy || !LEGACY_TAX_PATHS.includes(path))
    .flatMap(([path, item]) =>
      METHODS.flatMap((m) => {
        const op = item[m];
        return op === undefined ? [] : [{ method: m.toUpperCase(), path, op }];
      }),
    );
}

const SCHEMA_REF = /^#\/components\/schemas\/(.+)$/;

/** Every `$ref` string under `node`. */
export function refsIn(node: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(node)) for (const n of node) refsIn(n, out);
  else if (typeof node === "object" && node !== null)
    for (const [k, v] of Object.entries(node)) {
      if (k === "$ref" && typeof v === "string") out.add(v);
      else refsIn(v, out);
    }
  return out;
}

/** Names of the component schemas reachable from `root` (any part of the document). */
export function reachableSchemas(doc: OpenApiDoc, root: unknown): Set<string> {
  const seen = new Set<string>();
  const todo = [...refsIn(root)];
  for (let ref = todo.pop(); ref !== undefined; ref = todo.pop()) {
    const name = SCHEMA_REF.exec(ref)?.[1];
    if (name === undefined || seen.has(name)) continue;
    seen.add(name);
    todo.push(...refsIn(doc.components.schemas[name]));
  }
  return seen;
}

/** The cells of the rows of the Markdown table under `heading` of the spec. */
export function specTable(spec: string, heading: string): string[][] {
  const start = spec.indexOf(`\n${heading}\n`);
  if (start < 0) throw new Error(`heading not found in the spec: ${heading}`);
  const rest = spec.slice(start + heading.length + 2);
  const end = rest.search(/^#{1,3} /m);
  return (end < 0 ? rest : rest.slice(0, end))
    .split("\n")
    .filter((l) => l.startsWith("|") && !/^\|[\s:|-]+\|$/.test(l))
    .map((l) =>
      l
        .slice(1, -1)
        .split("|")
        .map((c) => c.trim()),
    );
}
