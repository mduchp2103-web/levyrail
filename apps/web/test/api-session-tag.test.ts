// @vitest-environment node
import { describe, expect, it } from "vitest";
import { ApiProblem, createApiClient, SessionTagMismatch } from "../src/api.js";

// ADR-005 §9 (#340): the client holds the tag of the session it shows and refuses answers of another.
const TA = "A".repeat(43);
const TB = "B".repeat(43);

interface Sent {
  path: string;
  method: string;
  expected: string | null;
}
function script(answers: Array<{ status?: number; tag?: string | null; body?: unknown }>) {
  const sent: Sent[] = [];
  let i = 0;
  const fetchImpl = (url: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    sent.push({
      path: url instanceof Request ? url.url : url.toString(),
      method: init?.method ?? "GET",
      expected: headers.get("Levyrail-Expected-Session"),
    });
    const a = answers[i++] ?? {};
    const h: Record<string, string> = { "Content-Type": "application/json" };
    if (a.tag) h["Levyrail-Session"] = a.tag;
    return Promise.resolve(
      new Response(JSON.stringify(a.body ?? {}), { status: a.status ?? 200, headers: h }),
    );
  };
  return { client: createApiClient(fetchImpl, () => "__Host-levyrail_csrf=c"), sent };
}

describe("api client: session tag (#340)", () => {
  it("adopts the tag of GET /v1/session; writes send it as expected, reads do not", async () => {
    const { client, sent } = script([{ tag: TA }, { tag: TA }, { tag: TA }]);
    await client.request("GET", "/v1/session");
    await client.request("GET", "/v1/usage");
    await client.request("POST", "/v1/api-keys", { kind: "human" });
    expect(sent.map((s) => s.expected)).toEqual([null, null, TA]);
  });

  it("drops an answer with another tag (org B's cookie in org A's tab), body unread", async () => {
    const { client } = script([{ tag: TA }, { tag: TB, body: { data: ["row of B"] } }]);
    await client.request("GET", "/v1/session");
    await expect(client.request("GET", "/v1/actions")).rejects.toBeInstanceOf(SessionTagMismatch);
  });

  it("drops a 2xx with no tag when one is known; a 401 without one is the session ending", async () => {
    const { client, sent } = script([
      { tag: TA },
      {},
      { status: 401, body: { code: "unauthorized" } },
      {},
    ]);
    await client.request("GET", "/v1/session");
    await expect(client.request("GET", "/v1/actions")).rejects.toBeInstanceOf(SessionTagMismatch);
    await expect(client.request("GET", "/v1/actions")).rejects.toBeInstanceOf(ApiProblem);
    await client.request("POST", "/v1/api-keys", {}); // tag forgotten by the 401: nothing expected
    expect(sent[3]?.expected).toBeNull();
  });

  it("a non-2xx with another tag is dropped too; 409 session_changed is a plain refusal", async () => {
    const { client } = script([
      { tag: TA },
      { status: 404, tag: TB, body: { code: "not_found" } },
      { status: 409, tag: TB, body: { code: "session_changed" } }, // the tag of the session found
    ]);
    await client.request("GET", "/v1/session");
    await expect(client.request("GET", "/v1/actions/x")).rejects.toBeInstanceOf(SessionTagMismatch);
    const err = await client.request("POST", "/v1/api-keys", {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiProblem);
    expect((err as ApiProblem).problem.code).toBe("session_changed");
  });

  it("a tagless GET /v1/session keeps the tag already known (a rollback is not a new session)", async () => {
    const { client, sent } = script([{ tag: TA }, {}, { tag: TA }]);
    await client.request("GET", "/v1/session");
    await client.request("GET", "/v1/session"); // no header: the tag stays
    await client.request("POST", "/v1/api-keys", {});
    expect(sent[2]?.expected).toBe(TA);
  });

  it("the tag comes from the GET /v1/session issued last, not the one answered last", async () => {
    const waiting: Array<(r: Response) => void> = [];
    const sent: Array<string | null> = [];
    const fetchImpl = (_url: RequestInfo | URL, init?: RequestInit) => {
      sent.push(new Headers(init?.headers).get("Levyrail-Expected-Session"));
      if (init?.method === "GET") return new Promise<Response>((resolve) => waiting.push(resolve));
      return Promise.resolve(
        new Response("{}", { status: 200, headers: { "Levyrail-Session": TB } }),
      );
    };
    const client = createApiClient(fetchImpl, () => "__Host-levyrail_csrf=c");
    const first = client.request("GET", "/v1/session");
    const second = client.request("GET", "/v1/session");
    const answer = (tag: string) =>
      new Response("{}", { status: 200, headers: { "Levyrail-Session": tag } });
    waiting[1]?.(answer(TB)); // the later question is answered first
    await second;
    waiting[0]?.(answer(TA)); // the earlier one lands last: it must not win
    await first;
    await client.request("POST", "/v1/api-keys", {});
    expect(sent[2]).toBe(TB);
  });

  it("an API that sends no tag is not checked and no header is sent (before the change)", async () => {
    const { client, sent } = script([{}, {}, {}]);
    await client.request("GET", "/v1/session");
    await client.request("GET", "/v1/usage");
    await client.request("POST", "/v1/api-keys", {});
    expect(sent.map((s) => s.expected)).toEqual([null, null, null]);
  });

  it("verify replaces the tag, DELETE /v1/session forgets it, /v1/auth/* is not checked", async () => {
    const { client, sent } = script([
      { tag: TA },
      { tag: TB },
      { tag: TB },
      { tag: TB },
      { status: 200, tag: TB },
      {},
      {},
    ]);
    await client.request("GET", "/v1/session");
    await client.request("POST", "/v1/auth/magic-link/verify", { token: "t" });
    await client.request("POST", "/v1/api-keys", {}); // expects TB
    await client.request("POST", "/v1/auth/magic-link", { email: "x@y.example" }); // exempt
    await client.request("DELETE", "/v1/session");
    await client.request("GET", "/v1/usage"); // no tag known: passes untagged
    await client.request("POST", "/v1/api-keys", {});
    expect(sent.map((s) => s.expected)).toEqual([null, TA, TB, TB, TB, null, null]);
  });
});
