// ADR-005 §9 (issue #340): the session tag on answers (`Levyrail-Session`) and the optional request
// header `Levyrail-Expected-Session`, with the problem `session_changed`. An additive change of v1
// (spec §1.9): a header on answers, an optional request header, one more code of the open set.
import { PROBLEMS } from "../../packages/contracts/src/problem.js";
import { describe, expect, it } from "vitest";
import { loadDoc, loadSpec, operations } from "./doc.js";

type Obj = Record<string, unknown>;
const ops = operations(loadDoc(), { legacy: false });
const takesCookie = (o: (typeof ops)[number]): boolean =>
  (o.op.security ?? []).some((alt) => "sessionCookie" in alt);
const cookieOps = ops.filter(takesCookie);
const headersOf = (r: unknown): Obj => ((r as Obj).headers ?? {}) as Obj;
const TAG = "Levyrail-Session";
const EXPECTED = "Levyrail-Expected-Session";

describe("the session tag (ADR-005 §9)", () => {
  it("session_changed is a 409 that is not retryable, and §1.7 says so", () => {
    expect((PROBLEMS as Record<string, unknown>).session_changed).toMatchObject({
      status: 409,
      retryable: false,
    });
    expect(loadSpec()).toMatch(/^\| `session_changed` +\| 409 +\| no +\|/m);
  });

  it("every answer of an operation that takes the cookie may carry the tag, never required (a key's answer has none)", () => {
    expect(cookieOps.length).toBeGreaterThan(10);
    for (const { method, path, op } of cookieOps) {
      for (const [code, r] of Object.entries(op.responses ?? {})) {
        const h = headersOf(r)[TAG] as Obj | undefined;
        expect(h, `${method} ${path} ${code}`).toBeDefined();
        expect(h?.required, `${method} ${path} ${code}`).not.toBe(true);
        expect(h?.schema, `${method} ${path} ${code}`).toMatchObject({
          type: "string",
          minLength: 43,
          maxLength: 43,
        });
      }
    }
  });

  it("the answer of verify that sets the cookie carries the tag of the new session", () => {
    const verify = ops.find((o) => o.op.operationId === "verifyMagicLink");
    expect(headersOf(verify?.op.responses?.["200"])[TAG]).toBeDefined();
    // a request with no cookie that fails has no session to name
    expect(headersOf(verify?.op.responses?.["400"])[TAG]).toBeUndefined();
    // ADR-005b §2.2: the sign-in code's verify answers as the link's does
    const code = ops.find((o) => o.op.operationId === "verifySignInCode");
    expect(headersOf(code?.op.responses?.["200"])[TAG]).toBeDefined();
    expect(headersOf(code?.op.responses?.["400"])[TAG]).toBeUndefined();
  });

  it("no answer of a route that never takes the cookie carries it", () => {
    for (const o of ops.filter(
      (x) =>
        !takesCookie(x) &&
        x.op.operationId !== "verifyMagicLink" &&
        x.op.operationId !== "verifySignInCode",
    ))
      for (const [code, r] of Object.entries(o.op.responses ?? {}))
        expect(headersOf(r)[TAG], `${o.method} ${o.path} ${code}`).toBeUndefined();
  });

  it("a write with the cookie may send Levyrail-Expected-Session, optional; nothing else takes it", () => {
    for (const o of ops) {
      const p = (o.op.parameters ?? []).find((x) => x.name === EXPECTED);
      if (takesCookie(o) && o.method !== "GET" && o.method !== "HEAD") {
        expect(p, `${o.method} ${o.path}`).toMatchObject({ in: "header", required: false });
      } else expect(p, `${o.method} ${o.path}`).toBeUndefined();
    }
  });

  it("a write with the cookie names session_changed where a client looks: its own 409 if it has one, else the default", () => {
    const writes = cookieOps.filter((o) => o.method !== "GET" && o.method !== "HEAD");
    expect(writes.length).toBeGreaterThan(5);
    for (const { method, path, op } of writes) {
      const text = (r: unknown): string => String((r as Obj | undefined)?.description);
      const own = op.responses?.["409"];
      if (own !== undefined) {
        expect(text(own), `${method} ${path} 409`).toContain("session_changed");
        // `default` does not apply to a status that is declared, so it must not claim a 409
        expect(text(op.responses?.default), `${method} ${path} default`).not.toContain("409");
      } else {
        expect(text(op.responses?.default), `${method} ${path} default`).toContain(
          "session_changed",
        );
      }
    }
  });

  it("the spec names both headers and the code where it speaks of the session", () => {
    const spec = loadSpec();
    const s = spec.slice(spec.indexOf("### 6.3 "), spec.indexOf("### 6.4 "));
    for (const w of [TAG, EXPECTED, "session_changed", "ADR-005"]) expect(s).toContain(w);
  });
});
