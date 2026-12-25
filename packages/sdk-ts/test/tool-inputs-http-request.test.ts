// `propose_action` tells an agent what an `http.request` payload holds (spec §4.11). The API's
// refusal names no field, so an agent that has to guess cannot learn it from the answer. The text
// is held to the API's own adapter: what it says is required, optional and allowed must be so there.
import { describe, expect, it } from "vitest";
import {
  HTTP_CHECK,
  HTTP_REQUEST_METHODS,
  httpRequestAdapter,
} from "../../actions-core/src/adapters/http-request.js";
import { ACTION_SNAPSHOT_SCHEMA } from "../../actions-core/src/snapshot.js";
import { TOOL_INPUTS } from "../src/index.js";

const text = TOOL_INPUTS.propose_action.fields.payload.description;
/** The names in backticks between two marks of the text. */
const named = (from: string, to: string): string[] => {
  const a = text.indexOf(from);
  const b = text.indexOf(to, a);
  expect(a, from).toBeGreaterThanOrEqual(0);
  expect(b, to).toBeGreaterThan(a);
  return [...text.slice(a, b).matchAll(/`([a-z0-9_]+)`/g)].map((m) => m[1] ?? "");
};
type Payload = Parameters<typeof httpRequestAdapter.prepare>[0];
const code = (payload: Record<string, unknown>): string => {
  try {
    httpRequestAdapter.prepare(payload as Payload);
    return "ok";
  } catch (e) {
    return (e as Error).message;
  }
};

const required = { method: "POST", url: "https://api.example.com/v1/orders", summary: "Order 1" };
const sha = "a".repeat(64);
/** The answer for a payload whose `verification` has these fields changed. */
const check = (change: Record<string, unknown>): string =>
  code({ ...required, verification: { ...optional.verification, ...change } });
const optional = {
  body_sha256: sha,
  verification: {
    check: "http_check",
    url: "https://api.example.com/v1/orders/1",
    expect: { status: 200, body_contains: "1", body_sha256: sha },
  },
};

/** The checks the adapter plans for a payload. */
const planned = (payload: Record<string, unknown>): string[] => {
  const prepared = httpRequestAdapter.prepare(payload as Payload);
  const snapshot = { schema: ACTION_SNAPSHOT_SCHEMA, ...prepared };
  return httpRequestAdapter
    .verification_plan(
      snapshot as unknown as Parameters<typeof httpRequestAdapter.verification_plan>[0],
    )
    .map((c) => c.check);
};

describe("what propose_action says of an http.request payload", () => {
  it("names the required fields, and the API refuses a payload without any one of them", () => {
    expect(named("these required fields", "It may also have")).toEqual(Object.keys(required));
    expect(code(required)).toBe("ok");
    for (const k of Object.keys(required))
      expect(
        code(Object.fromEntries(Object.entries(required).filter(([n]) => n !== k))),
        k,
      ).toMatch(/missing_field/);
  });

  it("names the optional fields at every level, and the API takes them all", () => {
    expect(named("It may also have", "takes no other field")).toEqual([
      ...Object.keys(optional),
      ...Object.keys(optional.verification),
      ...Object.keys(optional.verification.expect),
    ]);
    expect(code({ ...required, ...optional })).toBe("ok");
  });

  it("is right that no other field is taken", () => {
    expect(code({ ...required, headers: {} })).toMatch(/unknown_field/);
    expect(code({ ...required, body: "x" })).toMatch(/unknown_field/);
    expect(code({ ...required, note: "x" })).toMatch(/unknown_field/);
    expect(check({ note: "x" })).toMatch(/unknown_field/);
    expect(check({ expect: { status: 200, note: "x" } })).toMatch(/unknown_field/);
  });

  it("lists every method the API takes", () => {
    expect(text).toContain(`(${HTTP_REQUEST_METHODS.join(", ")})`);
  });

  it("is right about the address and the summary", () => {
    expect(text).toContain("https with no query string, fragment, user name or password");
    for (const url of [
      "http://a.example/x",
      "https://a.example/x?y=1",
      "https://a.example/x#y",
      "https://u:p@a.example/x",
    ])
      expect(code({ ...required, url }), url).toMatch(/invalid_url/);
    expect(text).toContain("1 to 500 characters, not blank");
    expect(code({ ...required, summary: "s".repeat(500) })).toBe("ok");
    expect(code({ ...required, summary: "s".repeat(501) })).toMatch(/invalid_summary/);
    expect(code({ ...required, summary: " " })).toMatch(/invalid_summary/);
  });

  it("is right about the hash", () => {
    expect(text).toContain("`body_sha256` (64 lower-case hex, ");
    for (const h of ["a".repeat(63), "a".repeat(32), "A".repeat(64)])
      expect(code({ ...required, body_sha256: h }), h).toMatch(/invalid_hash/);
  });

  it("is right about the method's case", () => {
    expect(code({ ...required, method: "post" })).toMatch(/invalid_method/);
  });

  it("is right about the check: its name, its address and what it may expect", () => {
    expect(text).toContain(`\`check\` ("${HTTP_CHECK}")`);
    expect(check({ check: "http_get" })).toMatch(/invalid_verification/);
    expect(text).toContain("a DNS name, and the same rules as for the first address");
    expect(text).toContain("the public https address");
    for (const url of [
      "http://a.example/x",
      "https://a.example/x?id=1",
      "https://u:p@a.example/x",
      "https://a.example/x#y",
      "https://10.0.0.1/x",
      "https://localhost/x",
    ])
      expect(check({ url }), url).toMatch(/invalid_verification/);
    expect(text).toContain("`status` (200 to 299)");
    expect([199, 200, 299, 300].map((status) => check({ expect: { status } }) === "ok")).toEqual([
      false,
      true,
      true,
      false,
    ]);
    expect(check({ expect: {} })).toMatch(/invalid_verification/);
    expect(text).toContain("`body_contains` (1 to 256 characters)");
    const contains = (n: number) =>
      check({ expect: { status: 200, body_contains: "b".repeat(n) } });
    expect([0, 1, 256, 257].map((n) => contains(n) === "ok")).toEqual([false, true, true, false]);
  });

  it("says that nothing is sent, and that without verification nothing is checked (rule 6)", () => {
    expect(text).toContain("Levyrail never sends it");
    expect(httpRequestAdapter.capabilities.execute).toBe(false);
    expect(text).toContain("Without `verification` its result stays self-reported.");
    expect(planned(required)).toEqual([]);
    expect(planned({ ...required, ...optional })).toEqual([HTTP_CHECK]);
  });

  it("tells the agent to leave execution_mode out: only the default is taken", () => {
    const mode = TOOL_INPUTS.propose_action.fields.execution_mode;
    expect(mode.optional).toBe(true);
    expect(mode.description).toMatch(/^Leave it out: the default, delegated,/);
    expect(mode.description).toContain("managed is refused to customer keys");
    expect(httpRequestAdapter.modes).toEqual(["delegated"]);
  });
});
