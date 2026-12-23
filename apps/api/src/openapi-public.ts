// The public projection of the OpenAPI document (docs/integrations/agent-discovery.md §4.2, spec §0):
// what an agent or a model may read to find out what the API does. One pure function, so the route
// that serves it (`GET /openapi.json`) and the generator of `llms-full.txt` (C3) cannot disagree.
//
// What is kept: operations whose `x-levyrail-status` is `implemented` and whose
// `x-levyrail-audience` is not `dashboard`. What is left out: `planned` and `internal` operations,
// the dashboard's session routes, every component no kept operation reaches, and any branch of a
// `oneOf`/`anyOf` that points at a component marked `x-levyrail-status: internal`. The projection
// copies; it never edits the document it is given.
type Json = Record<string, unknown>;

const METHODS = ["get", "put", "post", "delete", "patch", "head", "options", "trace"] as const;
const REF = /^#\/components\/([A-Za-z]+)\/(.+)$/;

const isObject = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** The `#/components/<kind>/<name>` that a node points at, if it is such a reference. */
function refOf(node: unknown): { kind: string; name: string } | undefined {
  if (!isObject(node) || typeof node.$ref !== "string") return undefined;
  const m = REF.exec(node.$ref);
  return m === null ? undefined : { kind: m[1] as string, name: m[2] as string };
}

export function publicOpenApi(doc: Json): Json {
  const components = isObject(doc.components) ? doc.components : {};
  const schemas = isObject(components.schemas) ? components.schemas : {};
  const isInternalRef = (node: unknown): boolean => {
    const r = refOf(node);
    if (r === undefined || r.kind !== "schemas") return false;
    const target = schemas[r.name];
    return isObject(target) && target["x-levyrail-status"] === "internal";
  };

  // 1. The operations that are kept, in the document's own order.
  const paths: Json = {};
  const srcPaths = isObject(doc.paths) ? doc.paths : {};
  for (const [path, item] of Object.entries(srcPaths)) {
    if (!isObject(item)) continue;
    const kept: Json = {};
    let any = false;
    for (const [key, value] of Object.entries(item)) {
      if ((METHODS as readonly string[]).includes(key)) {
        if (
          isObject(value) &&
          value["x-levyrail-status"] === "implemented" &&
          value["x-levyrail-audience"] !== "dashboard"
        ) {
          kept[key] = value;
          any = true;
        }
      } else kept[key] = value; // a path-level `parameters`, `summary`, … stays with its path
    }
    if (any) paths[path] = kept;
  }

  // 2. What the kept operations reach: components by reference, and the security schemes they name.
  const reached = new Map<string, Set<string>>();
  const securityNames = new Set<string>();
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (!isObject(node)) return node;
    const r = refOf(node);
    if (r !== undefined) {
      // An `internal` component is only ever dropped as a branch of a oneOf/anyOf; anywhere else the
      // projection would leave a reference that points at nothing, so it refuses to build.
      if (isInternalRef(node))
        throw new Error(`public OpenAPI: ${node.$ref as string} is internal`);
      const set = reached.get(r.kind) ?? new Set<string>();
      reached.set(r.kind, set);
      if (!set.has(r.name)) {
        set.add(r.name);
        const group = components[r.kind];
        if (isObject(group)) walk(group[r.name]);
      }
      return node;
    }
    const out: Json = {};
    for (const [key, value] of Object.entries(node)) {
      if ((key === "oneOf" || key === "anyOf") && Array.isArray(value))
        out[key] = value.filter((branch) => !isInternalRef(branch)).map(walk);
      else if (key === "security" && Array.isArray(value)) {
        for (const alt of value)
          if (isObject(alt)) for (const name of Object.keys(alt)) securityNames.add(name);
        out[key] = value;
      } else out[key] = walk(value);
    }
    return out;
  };
  const projectedPaths = walk(paths) as Json;
  if (Array.isArray(doc.security))
    for (const alt of doc.security)
      if (isObject(alt)) for (const name of Object.keys(alt)) securityNames.add(name);

  // 3. The components that were reached, in the document's own order. A reached component is copied
  // through the same walk, so an `internal` branch inside it is dropped as well.
  const outComponents: Json = {};
  for (const [kind, group] of Object.entries(components)) {
    if (!isObject(group)) continue;
    const names = kind === "securitySchemes" ? securityNames : reached.get(kind);
    if (names === undefined) continue;
    const kept: Json = {};
    for (const [name, value] of Object.entries(group)) {
      if (
        names.has(name) &&
        !(kind === "schemas" && isInternalRef({ $ref: `#/components/schemas/${name}` }))
      )
        kept[name] = walk(value);
    }
    if (Object.keys(kept).length > 0) outComponents[kind] = kept;
  }

  const out: Json = {};
  for (const [key, value] of Object.entries(doc)) {
    if (key === "paths") out.paths = projectedPaths;
    else if (key === "components") out.components = outComponents;
    else out[key] = value;
  }
  return out;
}
