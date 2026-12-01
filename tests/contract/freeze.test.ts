// LEV-014: the freeze rule of docs/api-spec-v1.md §1.9, as a check. After the `api-v1-freeze` tag
// only additions are allowed: a new endpoint, a new optional request field, a new response field.
// Everything else is a change that needs /v2. `breakingChanges(frozen, current)` lists what a PR
// broke; these tests pin what counts as breaking and what does not, one rule at a time.
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { type OpenApiDoc, loadDoc } from "./doc.js";
import { breakingChanges } from "./freeze.js";

type S = Record<string, unknown>;
const op = (over: S = {}): S => ({
  operationId: "op",
  "x-levyrail-status": "implemented",
  responses: { "200": { description: "ok" } },
  ...over,
});
const doc = (
  paths: Record<string, Record<string, S>>,
  schemas: Record<string, S> = {},
  securitySchemes?: Record<string, S>,
) =>
  ({
    openapi: "3.1.0",
    paths,
    components: { schemas, ...(securitySchemes === undefined ? {} : { securitySchemes }) },
  }) as unknown as OpenApiDoc;
const one = (o: S = op(), schemas: Record<string, S> = {}) =>
  doc({ "/v1/things": { post: o } }, schemas);
const body = (schema: S, required = true): S => ({
  required,
  content: { "application/json": { schema } },
});
const reply = (schema: S, extra: S = {}): S => ({
  description: "ok",
  content: { "application/json": { schema } },
  ...extra,
});
const obj = (properties: Record<string, S>, required: string[] = [], extra: S = {}): S => ({
  type: "object",
  properties,
  ...(required.length > 0 ? { required } : {}),
  ...extra,
});
const str: S = { type: "string" };
const num: S = { type: "number" };

const request = (schema: S, schemas: Record<string, S> = {}) =>
  one(op({ requestBody: body(schema) }), schemas);
const response = (schema: S, schemas: Record<string, S> = {}) =>
  one(op({ responses: { "200": reply(schema) } }), schemas);
const broken = (frozen: OpenApiDoc, current: OpenApiDoc) => breakingChanges(frozen, current);

describe("operations", () => {
  it("finds nothing in a document compared with itself", () => {
    const d = one(op({ requestBody: body(obj({ a: str }, ["a"])) }));
    expect(broken(d, d)).toEqual([]);
    expect(broken(loadDoc(), loadDoc())).toEqual([]);
  });

  it("allows a new endpoint and a new method, and refuses removing a path or a method", () => {
    const frozen = doc({ "/v1/a": { get: op(), post: op() } });
    expect(
      broken(frozen, doc({ "/v1/a": { get: op(), post: op() }, "/v1/b": { get: op() } })),
    ).toEqual([]);
    expect(broken(frozen, doc({ "/v1/a": { get: op(), post: op(), put: op() } }))).toEqual([]);
    expect(broken(frozen, doc({ "/v1/a": { get: op() } }))).toEqual([
      "POST /v1/a: operation removed",
    ]);
    expect(broken(frozen, doc({}))).toHaveLength(2);
    // a renamed path is a removal and an addition: only the removal is reported
    expect(broken(frozen, doc({ "/v1/a2": { get: op(), post: op() } }))).toHaveLength(2);
  });

  it("knows every HTTP method an operation can have", () => {
    const methods = ["get", "put", "post", "delete", "options", "head", "patch", "trace"];
    const all = doc({ "/v1/a": Object.fromEntries(methods.map((m) => [m, op()])) });
    expect(broken(all, all)).toEqual([]);
    expect(broken(all, doc({ "/v1/a": {} })).sort()).toEqual(
      methods.map((m) => `${m.toUpperCase()} /v1/a: operation removed`).sort(),
    );
  });

  it("refuses a change of the set of status codes, either way", () => {
    const frozen = one(
      op({ responses: { "200": { description: "ok" }, "404": { description: "n" } } }),
    );
    expect(broken(frozen, one(op({ responses: { "200": { description: "ok" } } })))).toEqual([
      "POST /v1/things: response 404 removed",
    ]);
    expect(
      broken(
        frozen,
        one(op({ responses: { "200": {}, "404": {}, "429": { description: "limit" } } })),
      ),
    ).toEqual(["POST /v1/things: response 429 added"]);
  });

  it("lets a planned operation become implemented, and nothing else change its status", () => {
    const withStatus = (s: string | undefined) =>
      one(op(s === undefined ? { "x-levyrail-status": undefined } : { "x-levyrail-status": s }));
    expect(broken(withStatus("planned"), withStatus("implemented"))).toEqual([]);
    expect(broken(withStatus("planned"), withStatus("planned"))).toEqual([]);
    expect(broken(withStatus("implemented"), withStatus("planned"))).toHaveLength(1);
    expect(broken(withStatus("implemented"), withStatus("internal"))).toHaveLength(1);
    expect(broken(withStatus("planned"), withStatus("internal"))).toHaveLength(1);
    expect(broken(withStatus("implemented"), withStatus(undefined))).toHaveLength(1);
  });

  it("refuses an operation that asks for a scope it did not ask for, and allows asking for fewer", () => {
    const scoped = (...scopes: string[]) => one(op({ security: [{ apiKey: scopes }] }));
    expect(broken(scoped("actions:read"), scoped("actions:read", "receipts:read"))).toHaveLength(1);
    expect(broken(scoped("actions:read", "receipts:read"), scoped("actions:read"))).toEqual([]);
    expect(
      broken(scoped("actions:read"), one(op({ security: [{ apiKey: ["actions:read"] }] }))),
    ).toEqual([]);
    expect(broken(one(op()), scoped("actions:read"))).toHaveLength(1); // was open, now needs a key
    expect(broken(scoped("actions:read"), one(op()))).toEqual([]);
  });
});

describe("parameters", () => {
  const param = (name: string, required: boolean, schema: S = str, where = "query"): S => ({
    name,
    in: where,
    required,
    schema,
  });
  const withParams = (...params: S[]) => one(op({ parameters: params }));

  it("allows a new optional parameter and refuses a removed or a new required one", () => {
    const frozen = withParams(param("limit", false));
    expect(broken(frozen, withParams(param("limit", false), param("cursor", false)))).toEqual([]);
    expect(broken(frozen, withParams())).toHaveLength(1);
    expect(broken(frozen, withParams(param("limit", false), param("cursor", true)))).toHaveLength(
      1,
    );
    // the same name in another place is another parameter: the old one is gone
    expect(broken(frozen, withParams(param("limit", false, str, "header")))).toEqual([
      "POST /v1/things: parameter query limit removed",
    ]);
  });

  it("refuses an optional parameter becoming required, and allows the reverse", () => {
    expect(broken(withParams(param("a", false)), withParams(param("a", true)))).toHaveLength(1);
    expect(broken(withParams(param("a", true)), withParams(param("a", false)))).toEqual([]);
  });

  it("refuses a change of a parameter's type", () => {
    expect(broken(withParams(param("a", false)), withParams(param("a", false, num)))).toHaveLength(
      1,
    );
  });
});

describe("a request body", () => {
  const frozenBody = obj({ a: str, b: num }, ["a"]);

  it("allows a new optional field and refuses a new required one", () => {
    expect(broken(request(frozenBody), request(obj({ a: str, b: num, c: str }, ["a"])))).toEqual(
      [],
    );
    expect(
      broken(request(frozenBody), request(obj({ a: str, b: num, c: str }, ["a", "c"]))),
    ).toHaveLength(1);
  });

  it("refuses removing a field and making an optional one required", () => {
    expect(broken(request(frozenBody), request(obj({ a: str }, ["a"])))).toHaveLength(1);
    expect(broken(request(frozenBody), request(obj({ a: str, b: num }, ["a", "b"])))).toHaveLength(
      1,
    );
    expect(broken(request(frozenBody), request(obj({ a: str, b: num }, [])))).toEqual([]); // looser
  });

  it("refuses a type that gains or loses null, and says one thing about a type change", () => {
    const t1 = (type: unknown) => request(obj({ a: { type } }));
    expect(broken(t1("string"), t1(["string", "null"]))).toHaveLength(1);
    expect(broken(t1(["string", "null"]), t1("string"))).toHaveLength(1);
    expect(broken(t1(["string", "null"]), t1(["null", "string"]))).toEqual([]);
    // a changed type is reported once, not again for what else differs between two types
    const was = request(obj({ a: { type: "string", format: "uuid", maxLength: 5 } }));
    const now = request(obj({ a: { type: "number", maxLength: 9 } }));
    expect(broken(was, now)).toHaveLength(1);
  });

  it("refuses a change of type or format, and of an enum in either direction", () => {
    expect(broken(request(obj({ a: str })), request(obj({ a: num })))).toHaveLength(1);
    expect(
      broken(request(obj({ a: str })), request(obj({ a: { type: "string", format: "uuid" } }))),
    ).toHaveLength(1);
    expect(
      broken(request(obj({ a: { type: "string", format: "uuid" } })), request(obj({ a: str }))),
    ).toHaveLength(1);
    const en = (...v: string[]) => request(obj({ a: { type: "string", enum: v } }));
    expect(broken(en("x", "y"), en("x", "y"))).toEqual([]);
    expect(broken(en("x", "y"), en("x"))).toHaveLength(1); // removing a value
    expect(broken(en("x"), en("x", "y"))).toHaveLength(1); // adding one: no enum grows (§1.9)
    expect(broken(en("x", "y"), en("y", "x"))).toEqual([]); // order is not meaning
    expect(
      broken(request(obj({ a: { const: "x" } })), request(obj({ a: { const: "y" } }))),
    ).toHaveLength(1);
  });

  it("refuses a limit that gets tighter, and allows it to get looser", () => {
    const lim = (k: string, v: number) => request(obj({ a: { type: "string", [k]: v } }));
    expect(broken(lim("maxLength", 10), lim("maxLength", 9))).toHaveLength(1);
    expect(broken(lim("maxLength", 10), lim("maxLength", 11))).toEqual([]);
    expect(broken(lim("minLength", 1), lim("minLength", 2))).toHaveLength(1);
    expect(broken(lim("minLength", 2), lim("minLength", 1))).toEqual([]);
    expect(broken(lim("maximum", 10), lim("maximum", 9))).toHaveLength(1);
    expect(broken(lim("maximum", 10), lim("maximum", 11))).toEqual([]);
    expect(broken(lim("minimum", 1), lim("minimum", 2))).toHaveLength(1);
    expect(broken(lim("minimum", 2), lim("minimum", 1))).toEqual([]);
    expect(broken(lim("maxItems", 10), lim("maxItems", 9))).toHaveLength(1);
    expect(broken(lim("minItems", 1), lim("minItems", 2))).toHaveLength(1);
    // a limit that did not exist is a new restriction; one that goes away is a relaxation
    expect(broken(request(obj({ a: str })), lim("maxLength", 10))).toHaveLength(1);
    expect(broken(lim("maxLength", 10), request(obj({ a: str })))).toEqual([]);
    expect(broken(request(obj({ a: str })), lim("minLength", 1))).toHaveLength(1);
    expect(broken(lim("minLength", 1), request(obj({ a: str })))).toEqual([]);
  });

  it("refuses a changed pattern, since two patterns cannot be compared", () => {
    const pat = (p: string | undefined) =>
      request(obj({ a: p === undefined ? str : { type: "string", pattern: p } }));
    expect(broken(pat("^a$"), pat("^a$"))).toEqual([]);
    expect(broken(pat("^a$"), pat("^b$"))).toHaveLength(1);
    expect(broken(pat(undefined), pat("^a$"))).toHaveLength(1);
    expect(broken(pat("^a$"), pat(undefined))).toHaveLength(1);
  });

  it("refuses a body that starts refusing unknown fields", () => {
    expect(
      broken(
        request(obj({ a: str })),
        request(obj({ a: str }, [], { additionalProperties: false })),
      ),
    ).toHaveLength(1);
    expect(
      broken(
        request(obj({ a: str }, [], { additionalProperties: false })),
        request(obj({ a: str })),
      ),
    ).toEqual([]);
  });

  it("compares the schema of unknown properties, and only a request minds their being refused", () => {
    const extra = (s: S) => request(obj({ a: str }, [], { additionalProperties: s }));
    expect(broken(extra(str), extra(str))).toEqual([]);
    expect(broken(extra(str), extra(num))).toHaveLength(1);
    const reply2 = (extraProps?: boolean) =>
      response(
        obj({ a: str }, [], extraProps === undefined ? {} : { additionalProperties: extraProps }),
      );
    expect(broken(reply2(), reply2(false))).toEqual([]); // a response that adds no unknowns is no loss
  });

  it("follows arrays, nested objects, references and variants", () => {
    expect(
      broken(
        request({ type: "array", items: obj({ a: str }) }),
        request({ type: "array", items: obj({ a: num }) }),
      ),
    ).toHaveLength(1);
    expect(
      broken(
        request(obj({ n: obj({ a: str }) })),
        request(obj({ n: obj({ a: str, b: str }, ["b"]) })),
      ),
    ).toHaveLength(1);
    const ref = { $ref: "#/components/schemas/X" };
    expect(
      broken(request(ref, { X: obj({ a: str }) }), request(ref, { X: obj({ a: str, b: str }) })),
    ).toEqual([]);
    expect(
      broken(request(ref, { X: obj({ a: str }) }), request(ref, { X: obj({ a: num }) })),
    ).toHaveLength(1);
    // a schema that refers to itself ends the walk
    const tree = obj({ child: { $ref: "#/components/schemas/Tree" } });
    expect(
      broken(
        request({ $ref: "#/components/schemas/Tree" }, { Tree: tree }),
        request({ $ref: "#/components/schemas/Tree" }, { Tree: tree }),
      ),
    ).toEqual([]);
    const variants = (...v: S[]) => request({ oneOf: v });
    expect(broken(variants(str, num), variants(str, num))).toEqual([]);
    expect(broken(variants(str, num), variants(str))).toHaveLength(1);
    expect(broken(variants(str), variants(str, num))).toHaveLength(1);
    expect(broken(variants(str, num), variants(num, str))).toHaveLength(2);
    for (const kw of ["oneOf", "anyOf", "allOf"]) {
      const v = (...list: S[]) => request({ [kw]: list });
      expect(broken(v(str, num), v(str, num)), kw).toEqual([]);
      expect(broken(v(str, num), v(str)), kw).toHaveLength(1);
      expect(broken(v(str), v(str, num)), kw).toHaveLength(1);
      expect(broken(v(str, num), v(str, str)), kw).toHaveLength(1);
    }
    // the same reference is judged in the direction it is used: a new required field of a shared
    // schema breaks the operation that receives it, not the one that returns it
    const shared = { $ref: "#/components/schemas/X" };
    const both = (x: S) =>
      doc(
        {
          "/v1/a": { get: op({ responses: { "200": reply(shared) } }) },
          "/v1/b": { post: op({ requestBody: body(shared) }) },
        },
        { X: x },
      );
    expect(broken(both(obj({ a: str })), both(obj({ a: str, c: str }, ["c"])))).toEqual([
      'POST /v1/b request body: new required property "c"',
    ]);
  });

  it("refuses a body that appears as required, disappears, or loses a content type", () => {
    const noBody = one(op());
    expect(broken(noBody, one(op({ requestBody: body(obj({}), true) })))).toHaveLength(1);
    expect(broken(noBody, one(op({ requestBody: body(obj({}), false) })))).toEqual([]);
    expect(broken(one(op({ requestBody: body(obj({})) })), noBody)).toHaveLength(1);
    // an optional body that becomes required is a new demand on every client that sent none
    const withBody = (required: boolean) => one(op({ requestBody: body(obj({}), required) }));
    expect(broken(withBody(false), withBody(true))).toHaveLength(1);
    expect(broken(withBody(true), withBody(false))).toEqual([]);
    const other = one(
      op({ requestBody: { required: true, content: { "text/plain": { schema: str } } } }),
    );
    expect(broken(one(op({ requestBody: body(obj({})) })), other)).toHaveLength(1);
  });
});

describe("a response", () => {
  it("allows a new field and refuses a removed one", () => {
    expect(broken(response(obj({ a: str })), response(obj({ a: str, b: str })))).toEqual([]);
    expect(broken(response(obj({ a: str, b: str })), response(obj({ a: str })))).toHaveLength(1);
  });

  it("refuses a field that stops being guaranteed, and allows one that starts", () => {
    expect(broken(response(obj({ a: str }, ["a"])), response(obj({ a: str })))).toHaveLength(1);
    expect(broken(response(obj({ a: str })), response(obj({ a: str }, ["a"])))).toEqual([]);
    // a new field that is always there is only an addition
    expect(broken(response(obj({ a: str })), response(obj({ a: str, b: str }, ["b"])))).toEqual([]);
  });

  it("refuses a change of type, format or enum, and of a limit that gets looser", () => {
    expect(broken(response(obj({ a: str })), response(obj({ a: num })))).toHaveLength(1);
    expect(
      broken(
        response(obj({ a: { type: "string", enum: ["x"] } })),
        response(obj({ a: { type: "string", enum: ["x", "y"] } })),
      ),
    ).toHaveLength(1);
    const lim = (k: string, v: number) => response(obj({ a: { type: "string", [k]: v } }));
    expect(broken(lim("maxLength", 10), lim("maxLength", 11))).toHaveLength(1);
    expect(broken(lim("maxLength", 10), lim("maxLength", 9))).toEqual([]);
    expect(broken(lim("minLength", 2), lim("minLength", 1))).toHaveLength(1);
    expect(broken(lim("minLength", 1), lim("minLength", 2))).toEqual([]);
    expect(broken(lim("maximum", 10), lim("maximum", 11))).toHaveLength(1);
    expect(broken(lim("minimum", 2), lim("minimum", 1))).toHaveLength(1);
    expect(broken(lim("maxItems", 10), lim("maxItems", 11))).toHaveLength(1);
    expect(
      broken(response(obj({ a: { type: "string", maxLength: 10 } })), response(obj({ a: str }))),
    ).toHaveLength(1);
    expect(
      broken(response(obj({ a: str })), response(obj({ a: { type: "string", maxLength: 10 } }))),
    ).toEqual([]);
    expect(broken(lim("minLength", 1), response(obj({ a: str })))).toHaveLength(1); // no minimum any more
    expect(broken(response(obj({ a: str })), lim("minLength", 1))).toEqual([]);
  });

  it("refuses a response header or a content type that disappears, and allows a new header", () => {
    const withHeaders = (...names: string[]) =>
      one(
        op({
          responses: {
            "429": reply(obj({}), {
              headers: Object.fromEntries(names.map((n) => [n, { schema: str }])),
            }),
          },
        }),
      );
    expect(
      broken(withHeaders("Retry-After"), withHeaders("Retry-After", "RateLimit-Reset")),
    ).toEqual([]);
    expect(broken(withHeaders("Retry-After"), withHeaders())).toHaveLength(1);
    const noContent = one(op({ responses: { "429": { description: "x" } } }));
    expect(broken(withHeaders(), noContent)).toHaveLength(1);
    expect(broken(noContent, withHeaders())).toEqual([]);
  });

  it("refuses a new variant of a response: a client that matched every variant now meets a new one", () => {
    expect(
      broken(
        response({ oneOf: [obj({ a: str })] }),
        response({ oneOf: [obj({ a: str }), obj({ b: str })] }),
      ),
    ).toHaveLength(1);
  });
});

describe("who may call: the ways to authenticate and the kind (review of the OpenAPI document, finding 9)", () => {
  const secured = (...alternatives: S[]) => one(op({ security: alternatives }));

  it("refuses dropping a way to authenticate, and allows adding one", () => {
    const key = { apiKey: ["actions:read"] };
    const cookie = { sessionCookie: [] };
    expect(broken(secured(key, cookie), secured(key))).toHaveLength(1);
    expect(broken(secured(key), secured(key, cookie))).toEqual([]);
    expect(broken(secured(key, cookie), secured(cookie, key))).toEqual([]);
  });

  it("does not count a narrower scope as a dropped way (the scope rule says it)", () => {
    expect(
      broken(secured({ apiKey: ["a:read", "b:read"] }), secured({ apiKey: ["a:read"] })),
    ).toEqual([]);
  });

  it("refuses a change of the kind of caller", () => {
    const kinded = (kind: string) => one(op({ "x-levyrail-kind": kind }));
    expect(broken(kinded("agent"), kinded("human"))).toHaveLength(1);
    expect(broken(kinded("any"), kinded("any"))).toEqual([]);
  });
});

describe("scope alternatives and the audience (second review of the document, round 2)", () => {
  const secured = (...alternatives: S[]) => one(op({ security: alternatives }));
  const a = { apiKey: ["actions:write"] };
  const b = { apiKey: ["approvals:decide"] };

  it("refuses dropping one alternative of the same scheme: a key that used it can no longer call", () => {
    expect(broken(secured(a, b), secured(a))).toHaveLength(1);
    expect(broken(secured(a, b), secured(a, b))).toEqual([]);
    expect(broken(secured(a), secured(a, { sessionCookie: [] }))).toEqual([]);
  });

  it("refuses two alternatives (OR) folded into one that asks for both (AND)", () => {
    expect(
      broken(secured(a, b), secured({ apiKey: ["actions:write", "approvals:decide"] })),
    ).not.toEqual([]);
  });

  it("refuses a change of the audience, either way", () => {
    const aud = (v?: string) => one(op(v === undefined ? {} : { "x-levyrail-audience": v }));
    expect(broken(aud(), aud("dashboard"))).toHaveLength(1);
    expect(broken(aud("dashboard"), aud())).toHaveLength(1);
    expect(broken(aud("dashboard"), aud("dashboard"))).toEqual([]);
  });

  it("lets the checks a fallback excludes grow (a new check gets its own variant)", () => {
    const fb = (known: string[]) =>
      obj({ check: { type: "string", not: { enum: known } } }, [], { "x-levyrail-fallback": true });
    const known = obj({ check: str, a: str });
    expect(
      broken(response({ anyOf: [known, fb(["x"])] }), response({ anyOf: [known, fb(["x", "y"])] })),
    ).toEqual([]);
  });
});

describe("what a schema excludes and defaults to (review of C1 on #448, S4)", () => {
  it("refuses a request field that gains `not`, and one whose default or propertyNames change", () => {
    expect(
      broken(request(obj({ a: str })), request(obj({ a: { ...str, not: { enum: ["x"] } } }))),
    ).toHaveLength(1);
    const lim = (d: number): S => obj({ limit: { type: "integer", default: d } });
    expect(broken(request(lim(25)), request(lim(10)))).toHaveLength(1);
    expect(broken(request(lim(25)), request(lim(25)))).toEqual([]);
    const names = (p: string): S => ({ type: "object", propertyNames: { pattern: p } });
    expect(broken(response(names("^a")), response(names("^b")))).toHaveLength(1);
  });

  it("allows an answer to exclude more values (a variant took them over), and no fewer", () => {
    const ex = (...v: string[]): S => obj({ a: { ...str, not: { enum: v } } });
    expect(broken(response(ex("x")), response(ex("x", "y")))).toEqual([]);
    expect(broken(response(ex("x", "y")), response(ex("x")))).toHaveLength(1);
  });
});

describe("a response union with a fallback (review of the OpenAPI document, finding 1)", () => {
  const fallback = obj({ check: str }, [], { "x-levyrail-fallback": true });
  const a = obj({ check: str, a: str });
  const b = obj({ check: str, b: str });

  it("allows a new variant: a client that reads the fallback already copes with one it does not know", () => {
    expect(
      broken(response({ anyOf: [a, fallback] }), response({ anyOf: [a, b, fallback] })),
    ).toEqual([]);
  });

  it("refuses a variant that disappears or changes, and a fallback that disappears", () => {
    expect(
      broken(response({ anyOf: [a, b, fallback] }), response({ anyOf: [a, fallback] })),
    ).toHaveLength(1);
    expect(
      broken(
        response({ anyOf: [a, fallback] }),
        response({ anyOf: [obj({ check: str, a: num }), fallback] }),
      ).length,
    ).toBeGreaterThan(0);
    expect(broken(response({ anyOf: [a, fallback] }), response({ anyOf: [a] }))).toHaveLength(1);
  });

  it("still refuses a new variant without a fallback, and a new variant of a oneOf", () => {
    expect(broken(response({ anyOf: [a] }), response({ anyOf: [a, b] }))).toHaveLength(1);
    expect(
      broken(response({ oneOf: [a, fallback] }), response({ oneOf: [a, b, fallback] })),
    ).toHaveLength(1);
  });

  it("does not let a request grow a variant under that rule", () => {
    expect(
      broken(request({ anyOf: [a, fallback] }), request({ anyOf: [a, b, fallback] })),
    ).toHaveLength(1);
  });
});

describe("what a generated client reads besides the body (C4 review of #317)", () => {
  const withSchemes = (securitySchemes: Record<string, S> | undefined) =>
    doc({ "/v1/things": { post: op() } }, {}, securitySchemes);
  const bearer: S = { type: "http", scheme: "bearer", bearerFormat: "opaque" };
  const key: S = { type: "apiKey", in: "header", name: "X-Key" };

  it("refuses a security scheme that goes away or changes how a credential is sent", () => {
    const frozen = withSchemes({ bearer, key });
    expect(broken(frozen, frozen)).toEqual([]);
    expect(broken(frozen, withSchemes({ bearer }))).toEqual(["security scheme key removed"]);
    expect(broken(frozen, withSchemes(undefined))).toHaveLength(2);
    // bearer -> an API key in a header is the case C4 found: a client sends the credential another way
    expect(
      broken(frozen, withSchemes({ bearer: { type: "apiKey", in: "header", name: "X-Key" }, key })),
    ).toEqual([
      "security scheme bearer: type changed from http to apiKey",
      "security scheme bearer: scheme changed from bearer to undefined",
      "security scheme bearer: in changed from undefined to header",
      "security scheme bearer: name changed from undefined to X-Key",
    ]);
    expect(broken(frozen, withSchemes({ bearer: { ...bearer, scheme: "basic" }, key }))).toEqual([
      "security scheme bearer: scheme changed from bearer to basic",
    ]);
    expect(broken(frozen, withSchemes({ bearer, key: { ...key, in: "query" } }))).toEqual([
      "security scheme key: in changed from header to query",
    ]);
    expect(broken(frozen, withSchemes({ bearer, key: { ...key, name: "X-Api-Key" } }))).toEqual([
      "security scheme key: name changed from X-Key to X-Api-Key",
    ]);
  });

  it("allows a new security scheme, and a change of what is only description", () => {
    const frozen = withSchemes({ bearer });
    expect(
      broken(frozen, withSchemes({ bearer, session: { type: "apiKey", in: "cookie", name: "s" } })),
    ).toEqual([]);
    expect(
      broken(frozen, withSchemes({ bearer: { ...bearer, bearerFormat: "lr_", description: "x" } })),
    ).toEqual([]);
    expect(broken(withSchemes(undefined), withSchemes({ bearer }))).toEqual([]);
  });

  const withHeader = (header: S | undefined) =>
    one(
      op({
        responses: {
          "429": reply(obj({}), { headers: header === undefined ? {} : { "Retry-After": header } }),
        },
      }),
    );

  it("judges the type of a response header like any other response value", () => {
    expect(broken(withHeader({ schema: str }), withHeader({ schema: str }))).toEqual([]);
    expect(
      broken(withHeader({ schema: str }), withHeader({ schema: { type: "boolean" } })),
    ).toEqual([
      'POST /v1/things response 429 header Retry-After: type changed from ["string"] to ["boolean"]',
    ]);
    expect(
      broken(withHeader({ schema: { type: "integer" } }), withHeader({ schema: str })),
    ).toHaveLength(1);
    expect(broken(withHeader({ schema: { type: "integer" } }), withHeader({}))).toHaveLength(1); // no type any more
    expect(
      broken(
        withHeader({ schema: { type: "integer", minimum: 0 } }),
        withHeader({ schema: { type: "integer" } }),
      ),
    ).toHaveLength(1);
    expect(broken(withHeader({}), withHeader({ schema: str }))).toHaveLength(1); // a type is a change too
  });

  it("refuses a header that was always there and no longer is, and allows the reverse", () => {
    const required = { schema: str, required: true };
    expect(broken(withHeader(required), withHeader({ schema: str }))).toEqual([
      "POST /v1/things: response 429 header Retry-After is no longer always present",
    ]);
    expect(broken(withHeader(required), withHeader({ schema: str, required: false }))).toHaveLength(
      1,
    );
    expect(broken(withHeader({ schema: str }), withHeader(required))).toEqual([]);
    expect(broken(withHeader(required), withHeader(required))).toEqual([]);
  });

  it("stops on a $ref it cannot follow, rather than reading it as nothing", () => {
    const shared = { $ref: "#/components/responses/R" };
    const frozen = one(op({ responses: { "200": reply(obj({ a: str })) } }));
    const refResponse = (r: S) => one(op({ responses: { "200": r } }));
    expect(() => broken(frozen, refResponse(shared))).toThrow("#/components/responses/R");
    expect(() => broken(refResponse(shared), frozen)).toThrow("#/components/responses/R");
    // every place a reference can stand
    const param = { $ref: "#/components/parameters/P" };
    expect(() =>
      broken(one(op({ parameters: [param] })), one(op({ parameters: [param] }))),
    ).toThrow("#/components/parameters/P");
    expect(() =>
      broken(one(op({ requestBody: { $ref: "#/components/requestBodies/B" } })), one(op())),
    ).toThrow("#/components/requestBodies/B");
    expect(() =>
      broken(
        withHeader({ $ref: "#/components/headers/H" }),
        withHeader({ $ref: "#/components/headers/H" }),
      ),
    ).toThrow("#/components/headers/H");
    expect(() =>
      broken(
        response({ $ref: "#/components/parameters/X" }),
        response({ $ref: "#/components/parameters/X" }),
      ),
    ).toThrow("#/components/parameters/X");
    // a reference on one side only is as bad, whichever side it is
    const href = { $ref: "#/components/headers/H" };
    expect(() => broken(withHeader({ schema: str }), withHeader(href))).toThrow("headers/H");
    expect(() => broken(withHeader(href), withHeader({ schema: str }))).toThrow("headers/H");
    const bref = { $ref: "#/components/requestBodies/B" };
    expect(() =>
      broken(one(op({ requestBody: body(obj({})) })), one(op({ requestBody: bref }))),
    ).toThrow("requestBodies/B");
    // the prefix is matched whole: another kind of component is not a schema of the same name
    expect(() =>
      broken(
        response({ $ref: "#/components/schemaz/X" }, { X: obj({ a: str }) }),
        response({ $ref: "#/components/schemaz/X" }, { X: obj({ a: str }) }),
      ),
    ).toThrow("schemaz/X");
    // a schema reference to a schema that is not there is as bad
    expect(() =>
      broken(
        response({ $ref: "#/components/schemas/Gone" }),
        response({ $ref: "#/components/schemas/Gone" }),
      ),
    ).toThrow("#/components/schemas/Gone");
    // and the references it does follow still work
    const ref = { $ref: "#/components/schemas/X" };
    expect(
      broken(response(ref, { X: obj({ a: str }) }), response(ref, { X: obj({ a: str }) })),
    ).toEqual([]);
  });
});

describe("the frozen document", () => {
  const path = fileURLToPath(new URL("../../apps/api/openapi.v1.frozen.json", import.meta.url));
  // Until the tag exists there is nothing to compare with; from then on every PR is checked.
  it.skipIf(!existsSync(path))("has not been broken by this change", () => {
    const frozen = JSON.parse(readFileSync(path, "utf8")) as OpenApiDoc;
    expect(breakingChanges(frozen, loadDoc())).toEqual([]);
  });
});
