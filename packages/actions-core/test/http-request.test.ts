// docs/lev-013/spec.md §4: the payload `levyrail.http_request.v1` (public contract).
import { describe, expect, it } from "vitest";
import {
  AdapterPayloadError,
  HTTP_REQUEST_ERROR_CODES,
  HTTP_REQUEST_METHODS,
  PayloadError,
  SnapshotError,
  actionSnapshot,
  canonicalPayload,
  httpRequestAdapter as adapter,
} from "../src/index.js";

const SHA = "a".repeat(64);
const ok = {
  method: "POST",
  url: "https://api.example.com/v1/orders",
  summary: "Create order 1234 for ACME",
};
const check = {
  check: "http_check",
  url: "https://shop.example.com/orders/1234",
  expect: { status: 200, body_contains: "Order 1234", body_sha256: SHA },
};
const prepare = (payload: unknown) => adapter.prepare(canonicalPayload(payload));
const refused = (payload: unknown): string => {
  try {
    prepare(payload);
  } catch (e) {
    if (e instanceof AdapterPayloadError) return `${e.code} ${e.path}`;
    throw e;
  }
  throw new Error("expected a refusal, but the payload was accepted");
};

describe("http.request prepare", () => {
  it("accepts the minimal and the full payload and names schema and target", () => {
    expect(prepare(ok)).toEqual({
      payload_schema: "levyrail.http_request.v1",
      payload: ok,
      target: { host: "api.example.com", url: "https://api.example.com/v1/orders" },
    });
    const full = { ...ok, body_sha256: SHA, verification: check };
    expect(prepare(full).payload).toEqual(full);
    for (const method of HTTP_REQUEST_METHODS)
      expect(prepare({ ...ok, method }).payload.method).toBe(method);
  });

  it("canonical URL: host lower-cased, default port dropped, IDN as punycode; the target keeps another port", () => {
    expect(prepare({ ...ok, url: "https://API.Example.COM:443/v1/Orders" }).target).toEqual({
      host: "api.example.com",
      url: "https://api.example.com/v1/Orders",
    });
    expect(prepare({ ...ok, url: "https://api.example.com:8443/x" }).target).toEqual({
      host: "api.example.com:8443",
      url: "https://api.example.com:8443/x",
    });
    expect(prepare({ ...ok, url: "https://bücher.example/x" }).target?.host).toBe(
      "xn--bcher-kva.example",
    );
    // A bare origin gets its path: that is the parser's canonical form, not a repair of content.
    expect(prepare({ ...ok, url: "https://api.example.com" }).payload.url).toBe(
      "https://api.example.com/",
    );
  });

  it("the customer's own target may be anywhere, a private address included: Levyrail does not call it", () => {
    for (const url of [
      "https://10.0.0.5/internal",
      "https://localhost:8443/x",
      "https://[::1]/x",
      "https://intranet/x",
    ])
      expect(prepare({ ...ok, url }).target?.url).toBe(url);
  });

  it("the shape is closed: no header, cookie, token, body or any other key, at any level", () => {
    for (const k of [
      "headers",
      "body",
      "cookie",
      "authorization",
      "token",
      "metadata",
      "Method",
      "__proto__",
    ]) {
      const payload: unknown = JSON.parse(
        JSON.stringify({ ...ok, x: 1 }).replace('"x"', JSON.stringify(k)),
      );
      expect(refused(payload)).toBe(`unknown_field $.${k}`);
    }
    expect(refused({ ...ok, verification: { ...check, headers: {} } })).toBe(
      "unknown_field $.verification.headers",
    );
    expect(refused({ ...ok, verification: { ...check, expect: { status: 200, json: {} } } })).toBe(
      "unknown_field $.verification.expect.json",
    );
  });

  it("refuses a missing field and a wrong method", () => {
    for (const k of ["method", "url", "summary"] as const) {
      const rest = Object.fromEntries(Object.entries(ok).filter(([key]) => key !== k));
      expect(refused(rest)).toBe(`missing_field $.${k}`);
    }
    for (const method of ["post", "TRACE", "CONNECT", "OPTIONS", "", 1, null, ["POST"]])
      expect(refused({ ...ok, method })).toBe("invalid_method $.method");
  });

  it("refuses a URL that is not absolute https, carries userinfo or a fragment, or needs repair", () => {
    const bad = [
      "http://api.example.com/x",
      "ftp://api.example.com/x",
      "//api.example.com/x",
      "/v1/orders",
      "api.example.com/x",
      "https://user:pw@api.example.com/x",
      "https://user@api.example.com/x",
      "https://api.example.com/x#frag",
      "https://api.example.com/x#",
      " https://api.example.com/x",
      "https://api.example.com/x ",
      "https://api.example.com/a b",
      "https://api.example.com/x\n",
      "https://api.example.com\\x",
      "https:///x",
      "https:/api.example.com/x",
      "https:api.example.com/x",
      "https://?x=1",
      "https://",
      `https://api.example.com/${"a".repeat(2048)}`,
      "",
      1,
      null,
    ];
    for (const url of bad) expect(refused({ ...ok, url })).toBe("invalid_url $.url");
    expect(() =>
      prepare({ ...ok, url: `https://a.example/${"a".repeat(2048 - 18)}` }),
    ).not.toThrow();
  });

  it("summary: 1 to 500 characters, not blank; hash: 64 lower-case hex", () => {
    expect(() => prepare({ ...ok, summary: "é".repeat(500) })).not.toThrow();
    expect(() => prepare({ ...ok, summary: "😀".repeat(500) })).not.toThrow();
    for (const summary of ["", "   ", "x".repeat(501), 1, null])
      expect(refused({ ...ok, summary })).toBe("invalid_summary $.summary");
    for (const h of [SHA.toUpperCase(), SHA.slice(1), `${SHA}0`, "", 1, null])
      expect(refused({ ...ok, body_sha256: h })).toBe("invalid_hash $.body_sha256");
  });

  it("verification: only http_check, a public https DNS name, a 2xx status and bounded expectations", () => {
    const v = (over: Record<string, unknown>) =>
      refused({ ...ok, verification: { ...check, ...over } });
    expect(v({ check: "public_url" })).toBe("invalid_verification $.verification.check");
    for (const url of [
      "http://shop.example.com/o",
      "https://10.0.0.5/o",
      "https://127.0.0.1/o",
      "https://2130706433/o",
      "https://[::1]/o",
      "https://localhost/o",
      "https://app.localhost/o",
      "https://intranet/o",
      "https://printer.local/o",
      "https://metadata.internal/o",
      "https://user@shop.example.com/o",
      "https://shop.example.com/o#x",
    ])
      expect(v({ url })).toBe("invalid_verification $.verification.url");
    for (const status of [199, 300, 404, 100, 0, -200, "200", null, true])
      expect(v({ expect: { status } })).toBe("invalid_verification $.verification.expect.status");
    expect(v({ expect: {} })).toBe("invalid_verification $.verification.expect.status");
    for (const body_contains of ["", "x".repeat(257), 1, null])
      expect(v({ expect: { status: 200, body_contains } })).toBe(
        "invalid_verification $.verification.expect.body_contains",
      );
    expect(v({ expect: { status: 200, body_sha256: "zz" } })).toBe(
      "invalid_verification $.verification.expect.body_sha256",
    );
    for (const whole of ["http_check", null, [], 1])
      expect(refused({ ...ok, verification: whole })).toBe("invalid_verification $.verification");
    expect(
      prepare({ ...ok, verification: { ...check, url: "https://Shop.Example.com:443/o" } }).payload,
    ).toMatchObject({
      verification: { url: "https://shop.example.com/o" },
    });
    expect(
      prepare({ ...ok, verification: { ...check, expect: { status: 204 } } }).payload,
    ).toMatchObject({
      verification: { expect: { status: 204 } },
    });
  });

  it("a fractional status never reaches the adapter: the payload rules refuse it first", () => {
    expect(() => prepare({ ...ok, verification: { ...check, expect: { status: 200.5 } } })).toThrow(
      PayloadError,
    );
  });

  it("errors come from the closed list and never quote the value", () => {
    try {
      prepare({ ...ok, url: "https://user:hunter2@api.example.com/" });
    } catch (e) {
      expect(e).toBeInstanceOf(AdapterPayloadError);
      expect((e as Error).message).not.toContain("hunter2");
      expect(HTTP_REQUEST_ERROR_CODES).toContain((e as AdapterPayloadError).code);
    }
    expect([...HTTP_REQUEST_ERROR_CODES].sort()).toEqual([
      "invalid_hash",
      "invalid_method",
      "invalid_summary",
      "invalid_url",
      "invalid_verification",
      "missing_field",
      "unknown_field",
    ]);
  });
});

describe("http.request URLs carry no query (issue #298)", () => {
  it("a query on the request URL is refused: a key or token there would be stored for ever", () => {
    for (const url of [
      "https://api.example.com/v1/orders?api_key=sk_live_123",
      "https://api.example.com/v1/search?q=shoes",
      "https://api.example.com/?",
      "https://api.example.com/v1/orders?",
      "https://api.example.com?x=1",
    ])
      expect(refused({ ...ok, url })).toBe("invalid_url $.url");
    try {
      prepare({ ...ok, url: "https://api.example.com/v1/orders?api_key=sk_live_123" });
    } catch (e) {
      expect((e as Error).message).not.toContain("sk_live_123");
    }
    // An encoded question mark in the path is path, not query.
    expect(prepare({ ...ok, url: "https://api.example.com/v1/what%3Fnow" }).target?.url).toBe(
      "https://api.example.com/v1/what%3Fnow",
    );
  });

  it("a query on the verification URL is refused too", () => {
    for (const url of [
      "https://shop.example.com/orders/1234?token=abc",
      "https://shop.example.com/o?",
    ])
      expect(refused({ ...ok, verification: { ...check, url } })).toBe(
        "invalid_verification $.verification.url",
      );
  });
});

describe("http.request estimate and plan", () => {
  const declared = { state: "known", amount_micros: "250000", currency: "USD", basis: "server_cap" } as const; // prettier-ignore

  it("the estimate is the customer's figure, never shown as a server cap", () => {
    expect(adapter.estimate(prepare(ok), declared)).toEqual({
      ...declared,
      basis: "customer_estimate",
    });
    expect(() => adapter.estimate(prepare(ok), null)).toThrow(SnapshotError);
  });

  it("the plan is the declared check, and it is inside the hash the approver approves", () => {
    const snap = (payload: unknown) =>
      actionSnapshot({
        action_type: "http.request",
        execution_mode: "delegated",
        org_id: "org-a",
        agent_id: "agent-a",
        ...prepare(payload),
        estimate: adapter.estimate(prepare(payload), declared),
        expires_at: "2026-12-10T10:00:00.000Z",
      });
    const withCheck = snap({ ...ok, verification: check });
    expect(adapter.verification_plan(withCheck.snapshot)).toEqual([
      { check: "http_check", params: check },
    ]);
    expect(adapter.verification_plan(snap(ok).snapshot)).toEqual([]);
    const other = snap({ ...ok, verification: { ...check, expect: { status: 201 } } });
    expect(other.hash).not.toBe(withCheck.hash);
    expect(snap(ok).hash).not.toBe(withCheck.hash);
    // The same request written with another host case is the same proposal.
    expect(snap({ ...ok, url: "https://API.example.com/v1/orders" }).hash).toBe(snap(ok).hash);
  });
});
