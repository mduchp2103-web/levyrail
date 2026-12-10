// @vitest-environment node
// The client calls of the agency client picker (ADR-005 §12, api-spec §6.3a, #278 7596319712).
// - A switch answers with a new session and a new tag: the client adopts it, and an answer
//   carrying the old session's tag after it is refused (ADR-005 §9).
// - `POST /v1/clients` carries the caller's `Idempotency-Key` as an RFC 9651 string; the session
//   guard passes it through.
// - A list, an add or a switch answer of another shape is `invalid_response`; a switch that lands
//   in another client than the one asked is one too (the caller then asks GET /v1/session).
// Two tenants: clients of account A (A1, A2) and of account B (B1).
import { describe, expect, it } from "vitest";
import { ApiProblem, createApiClient, SessionTagMismatch } from "../src/api.js";
import { createClientsApi } from "../src/clients.js";
import { createSessionGuard } from "../src/session-guard.js";

const TA = "A".repeat(43);
const TB = "B".repeat(43);
const A1 = "00000000-0000-4000-8000-0000000000a1";
const A2 = "00000000-0000-4000-8000-0000000000a2";
const B1 = "00000000-0000-4000-8000-0000000000b1";
const session = (org: string, name: string) => ({
  user: { id: "00000000-0000-4000-8000-0000000000aa", display_name: null, email: "a@example.com" },
  org: { id: org, name },
  expires_at: "2026-12-10T20:00:00Z",
  csrf_token: "t",
});

interface Sent {
  method: string;
  path: string;
  headers: Headers;
  body: unknown;
}
function script(answers: Array<{ status?: number; tag?: string | null; body?: unknown }>) {
  const sent: Sent[] = [];
  let i = 0;
  const fetchImpl = (url: RequestInfo | URL, init?: RequestInit) => {
    sent.push({
      method: init?.method ?? "GET",
      path: url instanceof Request ? url.url : url.toString(),
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined,
    });
    const a = answers[i++] ?? {};
    const h: Record<string, string> = { "Content-Type": "application/json" };
    if (a.tag) h["Levyrail-Session"] = a.tag;
    return Promise.resolve(
      new Response(JSON.stringify(a.body ?? {}), { status: a.status ?? 200, headers: h }),
    );
  };
  const client = createApiClient(fetchImpl, () => "__Host-levyrail_csrf=c");
  return { client, sent, clients: createClientsApi(client) };
}
const code = async (p: Promise<unknown>) => {
  const err: unknown = await p.then(
    () => null,
    (e: unknown) => e,
  );
  return err instanceof ApiProblem ? err.problem.code : err;
};

describe("a switch replaces the session the client shows", () => {
  it("adopts the new session's tag: its answers pass, the old session's are refused", async () => {
    const { client, clients } = script([
      { tag: TA, body: session(A1, "Client A1") },
      { tag: TB, body: session(A2, "Client A2") },
      { tag: TB, body: { data: [] } },
      { tag: TA, body: { data: ["row of A1"] } },
    ]);
    await client.request("GET", "/v1/session");
    expect((await clients.switchClient(A2)).org).toEqual({ id: A2, name: "Client A2" });
    await client.request("GET", "/v1/actions");
    await expect(client.request("GET", "/v1/actions")).rejects.toBeInstanceOf(SessionTagMismatch);
  });

  it("sends the client id and the old session's tag as expected (a switch is a write)", async () => {
    const { client, clients, sent } = script([
      { tag: TA, body: session(A1, "Client A1") },
      { tag: TB, body: session(A2, "Client A2") },
    ]);
    await client.request("GET", "/v1/session");
    await clients.switchClient(A2);
    expect(sent[1]?.method).toBe("POST");
    expect(sent[1]?.path).toBe("/v1/session/client");
    expect(sent[1]?.body).toEqual({ client_id: A2 });
    expect(sent[1]?.headers.get("Levyrail-Expected-Session")).toBe(TA);
    expect(sent[1]?.headers.get("X-CSRF-Token")).toBe("c");
  });

  it("a session of another client than the one asked is an unknown outcome, not a success", async () => {
    const { client, clients } = script([
      { tag: TA, body: session(A1, "Client A1") },
      { tag: TB, body: session(B1, "Client B1") },
    ]);
    await client.request("GET", "/v1/session");
    expect(await code(clients.switchClient(A2))).toBe("invalid_response");
  });

  it("a refusal keeps its code (404 not visible, 403 locked, 429)", async () => {
    const { clients } = script([
      { status: 404, body: { code: "not_found" } },
      { status: 403, body: { code: "account_locked" } },
      { status: 429, body: { code: "rate_limited" } },
    ]);
    expect(await code(clients.switchClient(B1))).toBe("not_found");
    expect(await code(clients.switchClient(A2))).toBe("account_locked");
    expect(await code(clients.switchClient(A2))).toBe("rate_limited");
  });
});

describe("adding a client", () => {
  it("sends the name and the caller's key as an RFC 9651 string, the same key on a retry", async () => {
    const { clients, sent } = script([
      { status: 201, body: { id: A2, name: "Client A2" } },
      { status: 200, body: { id: A2, name: "Client A2" } },
    ]);
    expect(await clients.addClient("Client A2", "key-1")).toEqual({ id: A2, name: "Client A2" });
    expect(await clients.addClient("Client A2", "key-1")).toEqual({ id: A2, name: "Client A2" });
    expect(sent.map((s) => [s.method, s.path, s.body, s.headers.get("Idempotency-Key")])).toEqual([
      ["POST", "/v1/clients", { name: "Client A2" }, '"key-1"'],
      ["POST", "/v1/clients", { name: "Client A2" }, '"key-1"'],
    ]);
  });

  it("no other request carries an Idempotency-Key", async () => {
    const { client, sent } = script([{}, {}]);
    await client.request("POST", "/v1/api-keys", {});
    await client.request("GET", "/v1/usage");
    expect(sent.map((s) => s.headers.get("Idempotency-Key"))).toEqual([null, null]);
  });

  it("a key that is not 1–255 printable characters is refused before anything is sent", async () => {
    const { client, sent } = script([]);
    for (const key of ["", "x".repeat(256), 'with"quote', "back\\slash", "new\nline", "é"])
      await expect(
        client.request("POST", "/v1/clients", {}, { idempotencyKey: key }),
      ).rejects.toThrow(/Idempotency-Key/);
    expect(sent).toEqual([]);
  });

  it("the session guard passes the key through", async () => {
    const { client, sent } = script([{ status: 201, body: { id: A2, name: "Client A2" } }]);
    const guard = createSessionGuard(client, { ended: () => undefined, check: () => undefined });
    await createClientsApi(guard.client).addClient("Client A2", "key-2");
    expect(sent[0]?.headers.get("Idempotency-Key")).toBe('"key-2"');
  });

  it("an answer without an id and a name is unreadable", async () => {
    const { clients } = script([
      { status: 201, body: { id: A2 } },
      { status: 201, body: {} },
    ]);
    expect(await code(clients.addClient("x", "k1"))).toBe("invalid_response");
    expect(await code(clients.addClient("x", "k2"))).toBe("invalid_response");
  });
});

describe("the client list", () => {
  it("sends the CSRF token on this read and returns each account's own list", async () => {
    const a = script([
      {
        body: {
          clients: [
            { id: A1, name: "Client A1", current: true },
            { id: A2, name: "Client A2", current: false },
          ],
        },
      },
    ]);
    const b = script([{ body: { clients: [{ id: B1, name: "Client B1", current: true }] } }]);
    expect((await a.clients.listClients()).map((c) => c.id)).toEqual([A1, A2]);
    expect((await b.clients.listClients()).map((c) => c.id)).toEqual([B1]);
    expect(a.sent[0]?.headers.get("X-CSRF-Token")).toBe("c");
  });

  it.each([
    ["no current client", [{ id: A1, name: "a", current: false }]],
    [
      "two current clients",
      [
        { id: A1, name: "a", current: true },
        { id: A2, name: "b", current: true },
      ],
    ],
    [
      "one id twice",
      [
        { id: A1, name: "a", current: true },
        { id: A1, name: "b", current: false },
      ],
    ],
    ["a row without a name", [{ id: A1, current: true }]],
    ["a current that is not a boolean", [{ id: A1, name: "a", current: "true" }]],
  ])("%s is unreadable", async (_, rows) => {
    const { clients } = script([{ body: { clients: rows } }]);
    expect(await code(clients.listClients())).toBe("invalid_response");
  });
});
