// @vitest-environment node
// The sign-in code's verify starts a session as the link's does (ADR-005b §2.2, ADR-005 §9): the
// real client adopts its `Levyrail-Session` tag, never compares it, and holds every later answer
// to that tag (C7 S1 on #2408). Two workspaces: A's tab signing in by code into B takes B's tag.
import { describe, expect, it } from "vitest";
import { createApiClient, SessionTagMismatch } from "../src/api.js";

const TA = "A".repeat(43);
const TB = "B".repeat(43);
const VERIFY = "/v1/auth/sign-in-code/verify";

function script(answers: Array<{ tag?: string }>) {
  const expected: (string | null)[] = [];
  let i = 0;
  const fetchImpl = (_url: RequestInfo | URL, init?: RequestInit) => {
    expected.push(new Headers(init?.headers).get("Levyrail-Expected-Session"));
    const a = answers[i++] ?? {};
    const h: Record<string, string> = { "Content-Type": "application/json" };
    if (a.tag) h["Levyrail-Session"] = a.tag;
    return Promise.resolve(new Response("{}", { status: 200, headers: h }));
  };
  return { client: createApiClient(fetchImpl, () => "__Host-levyrail_csrf=c"), expected };
}

describe("api client: the sign-in code's verify sets the session tag", () => {
  it.each([
    ["A", TA, TB],
    ["B", TB, TA],
  ])(
    "workspace %s: the tag is adopted, writes expect it, another tag is refused",
    async (_w, own, other) => {
      const { client, expected } = script([{ tag: own }, { tag: own }, { tag: other }]);
      await client.request("POST", VERIFY, { email: "a@a.example", code: "123456" });
      await client.request("POST", "/v1/api-keys", { kind: "human" });
      await expect(client.request("GET", "/v1/actions")).rejects.toBeInstanceOf(SessionTagMismatch);
      expect(expected[1]).toBe(own);
    },
  );

  it("a tab showing A that signs in by code into B adopts B's tag, not compares it", async () => {
    const { client, expected } = script([{ tag: TA }, { tag: TB }, { tag: TB }]);
    await client.request("GET", "/v1/session");
    await client.request("POST", VERIFY, { email: "b@b.example", code: "654321" });
    await client.request("POST", "/v1/api-keys", { kind: "human" });
    expect(expected[2]).toBe(TB);
  });
});
