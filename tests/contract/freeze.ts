// LEV-014: what the freeze of docs/api-spec-v1.md §1.9 forbids, as a function. After the
// `api-v1-freeze` tag only additions are allowed: a new endpoint, a new optional request field and
// a new response field. `breakingChanges` lists, in words, everything else a change did to a
// frozen OpenAPI document. It reads the document the way a generated client does, so a rule is
// judged in the direction that client depends on: a request is what a client sends (a server may
// accept more, never less), a response is what it relies on (a server may send more, never less).
import type { OpenApiDoc } from "./doc.js";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const asObj = (v: unknown): Obj => (isObj(v) ? v : {});
const asList = (v: unknown): unknown[] => (Array.isArray(v) ? (v as unknown[]) : []);
const keys = (v: unknown): string[] => Object.keys(asObj(v));
const strings = (v: unknown): string[] =>
  asList(v).filter((x): x is string => typeof x === "string");
const sameSet = (a: readonly unknown[], b: readonly unknown[]): boolean =>
  a.length === b.length && a.every((x) => b.some((y) => JSON.stringify(x) === JSON.stringify(y)));

/** Which side of the wire a schema describes. */
type Mode = "request" | "response";

const METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"] as const;

const MAX_KEYWORDS = ["maxLength", "maximum", "exclusiveMaximum", "maxItems", "maxProperties"];
const MIN_KEYWORDS = ["minLength", "minimum", "exclusiveMinimum", "minItems", "minProperties"];

interface Walk {
  readonly frozen: OpenApiDoc;
  readonly current: OpenApiDoc;
  readonly seen: Set<string>;
  readonly out: string[];
}

const SCHEMA_PREFIX = "#/components/schemas/";
/**
 * A reference this checker cannot follow must stop it: read as an empty object, its target could
 * change in any way afterwards and the check would still pass.
 */
const cannotFollow = (ref: string, where: string): never => {
  throw new Error(
    `freeze check: ${where} refers to ${ref}, and only ${SCHEMA_PREFIX}* is understood; ` +
      "write it out, or extend breakingChanges to follow it",
  );
};
const refName = (s: unknown): string | undefined => {
  const ref = asObj(s).$ref;
  if (typeof ref !== "string") return undefined;
  return ref.startsWith(SCHEMA_PREFIX) ? ref : cannotFollow(ref, "a schema");
};
/** A part of an operation that is not a schema (a response, a parameter, a header, a body). */
const plain = (v: unknown, where: string): Obj => {
  const ref = asObj(v).$ref;
  return typeof ref === "string" ? cannotFollow(ref, where) : asObj(v);
};
/** The schema a `$ref` points to (components only), or the schema itself. */
const deref = (doc: OpenApiDoc, s: unknown): Obj => {
  let cur: unknown = s;
  for (let i = 0; i < 32; i++) {
    const ref = refName(cur);
    if (ref === undefined) return asObj(cur);
    const target = asObj(doc.components.schemas)[ref.slice(SCHEMA_PREFIX.length)];
    if (target === undefined) return cannotFollow(ref, "a schema that is not in the document");
    cur = target;
  }
  return {};
};

const types = (s: Obj): unknown[] =>
  Array.isArray(s.type) ? s.type : s.type === undefined ? [] : [s.type];

function compareSchema(w: Walk, f: unknown, c: unknown, mode: Mode, at: string): void {
  const rf = refName(f);
  const rc = refName(c);
  if (rf !== undefined || rc !== undefined) {
    // a schema that refers to itself ends the walk the second time it is met
    const key = `${mode}|${rf ?? "-"}|${rc ?? "-"}`;
    if (w.seen.has(key)) return;
    w.seen.add(key);
  }
  const fs = deref(w.frozen, f);
  const cs = deref(w.current, c);
  const say = (message: string) => w.out.push(`${at}: ${message}`);

  if (!sameSet(types(fs), types(cs))) {
    say(`type changed from ${JSON.stringify(types(fs))} to ${JSON.stringify(types(cs))}`);
    return;
  }
  if (fs.format !== cs.format)
    say(`format changed from ${String(fs.format)} to ${String(cs.format)}`);
  if (fs.pattern !== cs.pattern) say("pattern changed");
  if (JSON.stringify(fs.const) !== JSON.stringify(cs.const)) say("const changed");
  // what a schema defaults to, and which names an object may have, are part of what a client reads
  if (JSON.stringify(fs.default) !== JSON.stringify(cs.default)) say("default changed");
  if (JSON.stringify(fs.propertyNames) !== JSON.stringify(cs.propertyNames))
    say("propertyNames changed");
  // `not` narrows what is accepted. An answer may exclude more values (a variant took them over:
  // the fallback of a union, `x-levyrail-fallback`); nothing else about `not` may change.
  if (JSON.stringify(fs.not) !== JSON.stringify(cs.not)) {
    const fnot = asObj(fs.not);
    const cnot = asObj(cs.not);
    const grows =
      mode === "response" &&
      fs.not !== undefined &&
      Object.keys(fnot).length === 1 &&
      Object.keys(cnot).length === 1 &&
      asList(fnot.enum).every((v) =>
        asList(cnot.enum).some((x) => JSON.stringify(x) === JSON.stringify(v)),
      );
    if (!grows) say("not changed");
  }

  const fe = asList(fs.enum);
  const ce = asList(cs.enum);
  for (const v of fe)
    if (!ce.some((x) => JSON.stringify(x) === JSON.stringify(v)))
      say(`enum value ${JSON.stringify(v)} removed`);
  for (const v of ce)
    if (!fe.some((x) => JSON.stringify(x) === JSON.stringify(v)))
      say(`enum value ${JSON.stringify(v)} added`);

  // A limit that a request meets must not get tighter; one a response meets must not get looser.
  const num = (v: unknown): number | undefined => (typeof v === "number" ? v : undefined);
  for (const k of MAX_KEYWORDS) {
    const [a, b] = [num(fs[k]), num(cs[k])];
    const worse =
      mode === "request"
        ? b !== undefined && (a === undefined || b < a)
        : a !== undefined && (b === undefined || b > a);
    if (worse) say(`${k} changed from ${String(a)} to ${String(b)}`);
  }
  for (const k of MIN_KEYWORDS) {
    const [a, b] = [num(fs[k]), num(cs[k])];
    const worse =
      mode === "request"
        ? b !== undefined && (a === undefined || b > a)
        : a !== undefined && (b === undefined || b < a);
    if (worse) say(`${k} changed from ${String(a)} to ${String(b)}`);
  }

  const fp = asObj(fs.properties);
  const cp = asObj(cs.properties);
  const fr = strings(fs.required);
  const cr = strings(cs.required);
  for (const name of keys(fp)) {
    if (!(name in cp)) say(`property "${name}" removed`);
    else compareSchema(w, fp[name], cp[name], mode, `${at}.${name}`);
  }
  for (const name of keys(cp))
    if (!(name in fp) && mode === "request" && cr.includes(name))
      say(`new required property "${name}"`);
  for (const name of keys(fp)) {
    if (!(name in cp)) continue;
    if (mode === "request" && cr.includes(name) && !fr.includes(name))
      say(`property "${name}" is now required`);
    if (mode === "response" && fr.includes(name) && !cr.includes(name))
      say(`property "${name}" is no longer always present`);
  }

  const fa = fs.additionalProperties;
  const ca = cs.additionalProperties;
  if (mode === "request" && fa !== false && ca === false) say("unknown properties are now refused");
  if (isObj(fa) && isObj(ca)) compareSchema(w, fa, ca, mode, `${at}.*`);

  if (fs.items !== undefined || cs.items !== undefined)
    compareSchema(w, fs.items, cs.items, mode, `${at}[]`);

  for (const kw of ["oneOf", "anyOf", "allOf"] as const) {
    const fv = asList(fs[kw]);
    const cv = asList(cs[kw]);
    // A response union that has a fallback (`x-levyrail-fallback`: a variant that accepts a member
    // the others do not know) may grow variants: a client that reads the fallback already copes
    // with one it does not know. Every frozen variant must still be there, unchanged.
    if (
      kw === "anyOf" &&
      mode === "response" &&
      fv.some((v) => asObj(v)["x-levyrail-fallback"] === true)
    ) {
      if (!cv.some((v) => asObj(v)["x-levyrail-fallback"] === true))
        say(`${kw} lost its fallback variant`);
      fv.forEach((v, i) => {
        const clean = cv.some((x) => {
          const trial: Walk = { ...w, out: [], seen: new Set(w.seen) };
          compareSchema(trial, v, x, mode, at);
          return trial.out.length === 0;
        });
        if (!clean) {
          say(`${kw} variant ${String(i)} was removed or changed`);
        }
      });
      continue;
    }
    if (fv.length !== cv.length)
      say(`${kw} has ${String(cv.length)} variants instead of ${String(fv.length)}`);
    else
      fv.forEach((v, i) => {
        compareSchema(w, v, cv[i], mode, `${at}/${kw}[${String(i)}]`);
      });
  }
}

const content = (v: unknown): Obj => asObj(asObj(v).content);

function compareOperation(w: Walk, label: string, f: Obj, c: Obj): void {
  const say = (message: string) => w.out.push(`${label}: ${message}`);

  // what a client may rely on to be there
  const fStatus = f["x-levyrail-status"];
  const cStatus = c["x-levyrail-status"];
  if (fStatus !== cStatus && !(fStatus === "planned" && cStatus === "implemented"))
    say(`x-levyrail-status changed from ${String(fStatus)} to ${String(cStatus)}`);

  const fCodes = keys(f.responses);
  const cCodes = keys(c.responses);
  for (const code of fCodes) if (!cCodes.includes(code)) say(`response ${code} removed`);
  for (const code of cCodes) if (!fCodes.includes(code)) say(`response ${code} added`);

  // a key needs no more than it needed
  const scopes = (o: Obj): string[] =>
    asList(o.security).flatMap((r) => Object.values(asObj(r)).flatMap(strings));
  const fOpen = asList(f.security).length === 0;
  const cOpen = asList(c.security).length === 0;
  if (fOpen && !cOpen) say("a credential is now required");
  // An alternative of `security` is a way to call (alternatives are OR; the schemes inside one are
  // AND). A client that could call with one frozen alternative must still be able to: some current
  // alternative names the same schemes and asks, of each, for no scope the frozen one did not. A
  // scope that is new is said by the rule below, once.
  const newScope = scopes(c).some((s) => !fOpen && !scopes(f).includes(s));
  if (!fOpen && !cOpen) {
    const parts = (r: unknown): [string, string[]][] =>
      Object.entries(asObj(r))
        .map(([k, v]): [string, string[]] => [k, strings(v)])
        .sort((x, y) => x[0].localeCompare(y[0]));
    const names = (r: unknown) => JSON.stringify(parts(r).map(([k]) => k));
    const cAlts = asList(c.security);
    for (const alt of asList(f.security)) {
      const same = cAlts.filter((x) => names(x) === names(alt));
      if (same.length === 0) say(`the way to authenticate ${names(alt)} was removed`);
      else if (
        !newScope &&
        !same.some((x) => {
          const have = new Map(parts(alt));
          return parts(x).every(([k, ss]) => ss.every((s) => have.get(k)?.includes(s) === true));
        })
      )
        say(
          `the way to authenticate ${JSON.stringify(asObj(alt))} was removed or now asks for more`,
        );
    }
  }
  if (f["x-levyrail-audience"] !== c["x-levyrail-audience"])
    say(
      `x-levyrail-audience changed from ${String(f["x-levyrail-audience"])} to ${String(c["x-levyrail-audience"])}`,
    );
  if (f["x-levyrail-kind"] !== c["x-levyrail-kind"])
    say(
      `x-levyrail-kind changed from ${String(f["x-levyrail-kind"])} to ${String(c["x-levyrail-kind"])}`,
    );
  const fScopes = scopes(f);
  for (const s of scopes(c)) if (!fOpen && !fScopes.includes(s)) say(`scope ${s} is now required`);

  const params = (o: Obj): Map<string, Obj> =>
    new Map(
      asList(o.parameters).map((p) => [
        `${String(asObj(p).in)} ${String(asObj(p).name)}`,
        plain(p, "a parameter"),
      ]),
    );
  const fp = params(f);
  const cp = params(c);
  for (const [name, p] of fp) {
    const q = cp.get(name);
    if (q === undefined) say(`parameter ${name} removed`);
    else {
      if (q.required === true && p.required !== true) say(`parameter ${name} is now required`);
      compareSchema(w, p.schema, q.schema, "request", `${label} parameter ${name}`);
    }
  }
  for (const [name, p] of cp)
    if (!fp.has(name) && p.required === true) say(`new required parameter ${name}`);

  const fb = plain(f.requestBody, "a request body");
  const cb = plain(c.requestBody, "a request body");
  if (f.requestBody !== undefined && c.requestBody === undefined) say("request body removed");
  else if (f.requestBody === undefined && c.requestBody !== undefined && cb.required === true)
    say("a request body is now required");
  else if (f.requestBody !== undefined) {
    if (cb.required === true && fb.required !== true) say("the request body is now required");
    for (const type of keys(fb.content)) {
      const next = asObj(content(cb)[type]);
      if (!(type in content(cb))) say(`request body type ${type} removed`);
      else
        compareSchema(
          w,
          asObj(content(fb)[type]).schema,
          next.schema,
          "request",
          `${label} request body`,
        );
    }
  }

  for (const code of fCodes) {
    if (!cCodes.includes(code)) continue;
    const fr = plain(asObj(f.responses)[code], `response ${code}`);
    const cr = plain(asObj(c.responses)[code], `response ${code}`);
    // a header is read like any value of a response: it stays, keeps its type, stays when it was
    // always there
    for (const h of keys(fr.headers)) {
      if (!(h in asObj(cr.headers))) {
        say(`response ${code} header ${h} removed`);
        continue;
      }
      const [a, b] = [
        plain(asObj(fr.headers)[h], "a header"),
        plain(asObj(cr.headers)[h], "a header"),
      ];
      if (a.required === true && b.required !== true)
        say(`response ${code} header ${h} is no longer always present`);
      compareSchema(w, a.schema, b.schema, "response", `${label} response ${code} header ${h}`);
    }
    for (const type of keys(fr.content)) {
      if (!(type in content(cr))) say(`response ${code} type ${type} removed`);
      else
        compareSchema(
          w,
          asObj(content(fr)[type]).schema,
          asObj(content(cr)[type]).schema,
          "response",
          `${label} response ${code}`,
        );
    }
  }
}

/** Everything in `current` that the freeze of docs/api-spec-v1.md §1.9 does not allow. */
export function breakingChanges(frozen: OpenApiDoc, current: OpenApiDoc): string[] {
  const w: Walk = { frozen, current, seen: new Set(), out: [] };
  // how a credential is sent: a client built for one scheme cannot use another
  const schemes = asObj(current.components.securitySchemes);
  for (const [name, f] of Object.entries(asObj(frozen.components.securitySchemes))) {
    if (!(name in schemes)) w.out.push(`security scheme ${name} removed`);
    else
      for (const k of ["type", "scheme", "in", "name"])
        if (asObj(f)[k] !== asObj(schemes[name])[k])
          w.out.push(
            `security scheme ${name}: ${k} changed from ${String(asObj(f)[k])} to ${String(asObj(schemes[name])[k])}`,
          );
  }
  for (const [path, item] of Object.entries(frozen.paths)) {
    for (const method of METHODS) {
      const f = asObj(item)[method];
      if (f === undefined) continue;
      const label = `${method.toUpperCase()} ${path}`;
      const c = asObj(asObj(current.paths[path])[method]);
      if (!isObj(asObj(current.paths[path])[method])) w.out.push(`${label}: operation removed`);
      else compareOperation(w, label, asObj(f), c);
    }
  }
  return w.out;
}
