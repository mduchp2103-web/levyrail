// ADR-005 §12 (docs/debut/f3b-f5-db-interfaces-spec.md Part A): an agency chooses its client by
// switching the session. The three session routes are `planned` until C2 serves them. Every
// negative case changes one part of a valid example.
import { PROBLEMS } from "../../packages/contracts/src/problem.js";
import {
  ClientList,
  CreateClientRequest,
  CreatedClient,
  SwitchClientRequest,
  SwitchClientResponse,
} from "../../packages/contracts/src/api/index.js";
import { describe, expect, it } from "vitest";
import { loadDoc, loadSpec } from "./doc.js";

const ok = (s: { safeParse(v: unknown): { success: boolean } }, v: unknown) =>
  s.safeParse(v).success;
const A1 = "01900000-0000-7000-8000-0000000000a1";
const A2 = "01900000-0000-7000-8000-0000000000a2";

describe("GET /v1/clients", () => {
  const list = {
    clients: [
      { id: A1, name: "Sample workspace", current: true },
      { id: A2, name: "Acme Bakery", current: false },
    ],
  };

  it("lists the clients the session may choose: id, name and which one is the session's", () => {
    expect(ClientList.safeParse(list).error?.issues).toBeUndefined();
  });

  it("has exactly one current client (the session's own) and each client once", () => {
    const [a, b] = list.clients as [object, object];
    expect(ok(ClientList, { clients: [a, { ...b, current: true }] })).toBe(false);
    expect(ok(ClientList, { clients: [{ ...a, current: false }, b] })).toBe(false);
    expect(ok(ClientList, { clients: [] })).toBe(false);
    expect(ok(ClientList, { clients: [a, { ...b, id: A1 }] })).toBe(false);
  });

  it("is closed: no account, org or other field", () => {
    expect(ok(ClientList, { ...list, account_id: A1 })).toBe(false);
    const [a] = list.clients as [object];
    expect(ok(ClientList, { clients: [{ ...a, org_id: A1 }] })).toBe(false);
    expect(ok(ClientList, { clients: [{ ...a, current: "yes" }] })).toBe(false);
    expect(ok(ClientList, { clients: [{ ...a, id: "not-a-uuid" }] })).toBe(false);
    expect(ok(ClientList, {})).toBe(false);
  });
});

describe("POST /v1/session/client", () => {
  it("takes one client id and nothing else (the one body of the API that names a tenant)", () => {
    expect(ok(SwitchClientRequest, { client_id: A2 })).toBe(true);
    expect(ok(SwitchClientRequest, {})).toBe(false);
    // a malformed id is 400 validation_failed before the database (ADR-005 §12 item 6)
    for (const bad of ["", "a2", `${A2}x`, 42, null])
      expect(ok(SwitchClientRequest, { client_id: bad }), String(bad)).toBe(false);
    for (const extra of ["org_id", "user_id", "expires_at", "account_id"])
      expect(ok(SwitchClientRequest, { client_id: A2, [extra]: A1 }), extra).toBe(false);
  });

  const answer = {
    user: { id: A1, display_name: null, email: "owner@acme.example" },
    org: { id: A2, name: "Acme Bakery" },
    expires_at: "2026-12-09T18:00:00.000Z",
    locked: false,
    csrf_token: "c".repeat(43),
  };

  it("answers the body of GET /v1/session for the new session plus its new csrf_token", () => {
    expect(SwitchClientResponse.safeParse(answer).error?.issues).toBeUndefined();
    expect(ok(SwitchClientResponse, { ...answer, csrf_token: undefined })).toBe(false);
    expect(ok(SwitchClientResponse, { ...answer, csrf_token: "short" })).toBe(false);
    expect(ok(SwitchClientResponse, { ...answer, expires_at: "2026-12-09T19:00:00+01:00" })).toBe(
      false,
    );
    expect(ok(SwitchClientResponse, { ...answer, session_id: A1 })).toBe(false);
  });
});

describe("POST /v1/clients", () => {
  it("takes a name and nothing else: never a budget, a currency or an org", () => {
    expect(ok(CreateClientRequest, { name: "Acme Bakery" })).toBe(true);
    expect(ok(CreateClientRequest, {})).toBe(false);
    for (const [k, v] of [
      ["budget", "5000000"],
      ["budget_micros", "5000000"],
      ["currency", "EUR"],
      ["org_id", A1],
      ["parent_id", A1],
      ["client_id", A2],
    ] as const)
      expect(ok(CreateClientRequest, { name: "Acme Bakery", [k]: v }), k).toBe(false);
  });

  it("the name follows display_name of §4.12a: 1–80 readable characters on one line, after NFC", () => {
    const named = (name: unknown) => ok(CreateClientRequest, { name });
    expect(named("a".repeat(80))).toBe(true);
    expect(named("é".repeat(80))).toBe(true); // 80 after NFC
    expect(named("Café Ünïcode 東京")).toBe(true);
    for (const bad of [
      "",
      "   ",
      "​",
      "a".repeat(81),
      "Acme\nBakery",
      "Acme\r\nBakery",
      "Acme\tBakery",
      "Acme\u0000",
      "Acme ‮yrekaB",
      "Acme\u{e0041}",
      null,
      42,
    ])
      expect(named(bad), JSON.stringify(bad)).toBe(false);
  });

  it("answers the new client's id and name, the same body on a replay", () => {
    expect(ok(CreatedClient, { id: A2, name: "Acme Bakery" })).toBe(true);
    expect(ok(CreatedClient, { id: A2, name: "Acme Bakery", current: false })).toBe(false);
    expect(ok(CreatedClient, { id: A2 })).toBe(false);
    expect(ok(CreatedClient, { id: "x", name: "Acme Bakery" })).toBe(false);
  });
});

describe("client_limit_reached", () => {
  it("is a 409 that a retry does not cure", () => {
    expect(PROBLEMS.client_limit_reached).toMatchObject({ status: 409, retryable: false });
  });

  it("is in the spec's table with that status", () => {
    expect(loadSpec()).toMatch(/^\| `client_limit_reached` +\| 409 +\| no +\|/m);
  });
});

describe("the OpenAPI document", () => {
  const doc = loadDoc();
  type Obj = Record<string, unknown>;
  const op = (path: string, method: string) =>
    doc.paths[path]?.[method] as
      | (Obj & {
          parameters?: Obj[];
          responses?: Record<string, Obj & { headers?: Obj }>;
          requestBody?: { content?: Record<string, { schema?: Obj }> };
        })
      | undefined;
  const ROUTES = [
    ["/v1/clients", "get", "listClients"],
    ["/v1/clients", "post", "createClient"],
    ["/v1/session/client", "post", "switchSessionClient"],
  ] as const;
  const describes = (path: string, method: string, status: string) =>
    String(op(path, method)?.responses?.[status]?.description);
  const param = (path: string, method: string, name: string) =>
    op(path, method)?.parameters?.find((p) => p.name === name);

  it("has the three routes, session only, for the dashboard, planned until C2 serves them", () => {
    for (const [path, method, id] of ROUTES) {
      const o = op(path, method);
      expect(o, `${method} ${path}`).toBeDefined();
      expect(o?.operationId).toBe(id);
      expect(o?.["x-levyrail-status"]).toBe("planned");
      expect(o?.["x-levyrail-kind"]).toBe("session");
      expect(o?.["x-levyrail-audience"]).toBe("dashboard");
      expect(o?.security).toEqual([{ sessionCookie: [] }]);
    }
  });

  it("asks every one of them for the CSRF token, the list too (it lists tenants)", () => {
    for (const [path, method] of ROUTES) {
      expect(param(path, method, "X-CSRF-Token")?.required, `${method} ${path}`).toBe(true);
      expect(describes(path, method, "403")).toContain("csrf_failed");
    }
  });

  it("refuses an agent key and a person's key the way the other session-only routes do", () => {
    for (const [path, method] of ROUTES) {
      const forbidden = describes(path, method, "403");
      for (const code of ["wrong_principal_kind", "session_required", "account_locked"])
        expect(forbidden, `${method} ${path} ${code}`).toContain(code);
      expect(describes(path, method, "429")).toContain("rate_limited");
      expect(op(path, method)?.responses?.["429"]?.headers).toHaveProperty("Retry-After");
    }
  });

  it("names the answers of the switch: the new session with cookies, the one 404, the lock", () => {
    const path = "/v1/session/client";
    const ok200 = op(path, "post")?.responses?.["200"];
    expect(JSON.stringify(ok200?.content)).toContain("#/components/schemas/SwitchClientResponse");
    expect(ok200?.headers).toHaveProperty("Set-Cookie");
    expect(ok200?.headers).toHaveProperty("Levyrail-Session");
    expect(describes(path, "post", "404")).toContain("not_found");
    expect(describes(path, "post", "403")).toContain("account_locked");
    expect(describes(path, "post", "default")).toContain("session_changed");
    expect(param(path, "post", "Idempotency-Key")).toBeUndefined();
  });

  it("makes the add idempotent: 201, a replay 200 with the same body, and the limit", () => {
    const path = "/v1/clients";
    expect(param(path, "post", "Idempotency-Key")?.required).toBe(true);
    const answers = op(path, "post")?.responses ?? {};
    for (const status of ["201", "200"])
      expect(JSON.stringify(answers[status]?.content), status).toContain(
        "#/components/schemas/CreatedClient",
      );
    expect(describes(path, "post", "409")).toContain("client_limit_reached");
    expect(describes(path, "post", "409")).toContain("idempotency_key_mismatch");
    expect(describes(path, "post", "409")).toContain("session_changed");
    expect(describes(path, "post", "400")).toContain("idempotency_key_missing");
  });

  it("keeps the request bodies closed", () => {
    for (const name of ["SwitchClientRequest", "CreateClientRequest"])
      expect(doc.components.schemas[name]?.additionalProperties, name).toBe(false);
  });
});

describe("the spec", () => {
  const spec = loadSpec();
  it("gives §1.4 its one exception, in the words of ADR-005 §12 item 15", () => {
    const tenant = spec.slice(spec.indexOf("### 1.4 "), spec.indexOf("### 1.5 "));
    expect(tenant.replace(/\s+/g, " ")).toContain(
      "A session chooses its client only through `POST /v1/session/client`, among those its credential allows; no other route takes a tenant id.",
    );
  });

  it("says the report and its branding are of the session's client", () => {
    for (const [from, to] of [
      ["### 4.12 ", "### 4.12a "],
      ["### 4.12a ", "### 4.13 "],
    ] as const)
      expect(spec.slice(spec.indexOf(from), spec.indexOf(to)), from).toContain(
        "the session's client",
      );
  });
});
