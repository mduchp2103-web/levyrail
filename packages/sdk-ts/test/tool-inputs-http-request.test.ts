// `propose_action` tells an agent what an `http.request` payload holds (spec §4.11). The API's
// refusal names no field, so an agent that has to guess cannot learn it from the answer. The text
// is held to the API's own adapter: what it says is required, optional and allowed must be so there.
import { describe, expect, it } from "vitest";
import {
  HTTP_REQUEST_METHODS,
  httpRequestAdapter,
} from "../../actions-core/src/adapters/http-request.js";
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
const optional = {
  body_sha256: sha,
  verification: {
    check: "http_check",
    url: "https://api.example.com/v1/orders/1",
    expect: { status: 200, body_contains: "1", body_sha256: sha },
  },
};

describe("what propose_action says of an http.request payload", () => {
  it("names the required fields, and the API refuses a payload without any one of them", () => {
    expect(named("Required:", "Optional:")).toEqual(Object.keys(required));
    expect(code(required)).toBe("ok");
    for (const k of Object.keys(required))
      expect(
        code(Object.fromEntries(Object.entries(required).filter(([n]) => n !== k))),
        k,
      ).toMatch(/missing_field/);
  });

  it("names the optional fields at every level, and the API takes them all", () => {
    expect(named("Optional:", "No other field")).toEqual([
      ...Object.keys(optional),
      ...Object.keys(optional.verification),
      ...Object.keys(optional.verification.expect),
    ]);
    expect(code({ ...required, ...optional })).toBe("ok");
  });

  it("is right that no other field is taken", () => {
    expect(code({ ...required, headers: {} })).toMatch(/unknown_field/);
    expect(code({ ...required, body: "x" })).toMatch(/unknown_field/);
  });

  it("lists every method the API takes", () => {
    expect(text).toContain(`(${HTTP_REQUEST_METHODS.join(", ")})`);
  });

  it("is right about the address and the summary", () => {
    expect(text).toContain("https with no query string or fragment");
    for (const url of ["http://a.example/x", "https://a.example/x?y=1", "https://a.example/x#y"])
      expect(code({ ...required, url }), url).toMatch(/invalid_url/);
    expect(text).toContain("1 to 500 characters");
    expect(code({ ...required, summary: "s".repeat(500) })).toBe("ok");
    expect(code({ ...required, summary: "s".repeat(501) })).toMatch(/invalid_summary/);
    expect(code({ ...required, summary: " " })).toMatch(/invalid_summary/);
  });

  it("is right about the status it may expect", () => {
    expect(text).toContain("200 to 299");
    const at = (status: number) =>
      code({
        ...required,
        verification: { ...optional.verification, expect: { status } },
      });
    expect([at(199), at(200), at(299), at(300)]).toEqual([
      expect.stringMatching(/invalid_verification/),
      "ok",
      "ok",
      expect.stringMatching(/invalid_verification/),
    ]);
  });
});
