// @vitest-environment node
// The client calls of the Members screen (ADR-017, api-spec §6.3b), through the real `ApiClient`
// with a scripted fetch:
// - `GET /v1/members` is read exactly as the contract (`MembersResponse`): exactly one `you`, no
//   `user_id` twice, a role among the four, no other field. Anything else is `invalid_response`.
// - `PUT /v1/members/{user_id}/role` sends `{ role }` only, with the id kept in its path segment,
//   and its answer must be the member that was asked for.
// - No org id is ever sent: the org is the session's (hard rule 2).
// Two tenants: members of org A and of org B.
import { describe, expect, it } from "vitest";
import { ApiProblem, createApiClient } from "../src/api.js";
import { createMembersApi, listMembers, setMemberRole } from "../src/members.js";

const A_OWNER = "00000000-0000-4000-8000-0000000000a1";
const A_VIEWER = "00000000-0000-4000-8000-0000000000a2";
const B_OWNER = "00000000-0000-4000-8000-0000000000b1";
const ORG_A = "00000000-0000-4000-8000-00000000000a";

const member = (
  user_id: string,
  role: string,
  you = false,
  display_name: string | null = null,
) => ({
  user_id,
  display_name,
  role,
  you,
});

interface Sent {
  method: string;
  path: string;
  headers: Headers;
  body: string | undefined;
}
function script(answers: Array<{ status?: number; body?: unknown; raw?: string }>) {
  const sent: Sent[] = [];
  let i = 0;
  const fetchImpl = (url: RequestInfo | URL, init?: RequestInit) => {
    sent.push({
      method: init?.method ?? "GET",
      path: url instanceof Request ? url.url : url.toString(),
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? init.body : undefined,
    });
    const a = answers[i++] ?? {};
    return Promise.resolve(
      new Response(a.raw ?? JSON.stringify(a.body ?? {}), {
        status: a.status ?? 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
  };
  const client = createApiClient(fetchImpl, () => "__Host-levyrail_csrf=c");
  return { client, sent };
}
const code = async (p: Promise<unknown>) => {
  const err: unknown = await p.then(
    () => null,
    (e: unknown) => e,
  );
  return err instanceof ApiProblem ? `${err.problem.status} ${err.problem.code}` : err;
};

describe("GET /v1/members", () => {
  it("reads the list as the server ordered it", async () => {
    const list = [
      member(A_OWNER, "owner", true, "Owner A"),
      member(A_VIEWER, "viewer", false, null),
    ];
    const { client, sent } = script([{ body: { members: list } }]);
    expect(await listMembers(client)).toEqual(list);
    expect(sent.map((s) => `${s.method} ${s.path}`)).toEqual(["GET /v1/members"]);
    expect(sent[0]?.body).toBeUndefined();
  });

  it("one member (only you) is a list", async () => {
    const { client } = script([{ body: { members: [member(A_OWNER, "owner", true)] } }]);
    expect(await listMembers(client)).toHaveLength(1);
  });

  const malformed: Array<[string, unknown]> = [
    [
      "two members marked you",
      { members: [member(A_OWNER, "owner", true), member(A_VIEWER, "viewer", true)] },
    ],
    ["no member marked you", { members: [member(A_OWNER, "owner")] }],
    ["an empty list (nobody is you)", { members: [] }],
    ["a user id twice", { members: [member(A_OWNER, "owner", true), member(A_OWNER, "viewer")] }],
    ["an unknown role", { members: [member(A_OWNER, "superuser", true)] }],
    ["a role in another case", { members: [member(A_OWNER, "Owner", true)] }],
    ["a user id that is not a UUID", { members: [member("u-1", "owner", true)] }],
    [
      "a display name that is a number",
      { members: [{ ...member(A_OWNER, "owner", true), display_name: 7 }] },
    ],
    ["a missing display name", { members: [{ user_id: A_OWNER, role: "owner", you: true }] }],
    ["you as a string", { members: [{ ...member(A_OWNER, "owner"), you: "true" }] }],
    [
      "an extra field on a member (an e-mail)",
      { members: [{ ...member(A_OWNER, "owner", true), email: "x@example.com" }] },
    ],
    ["an extra field on the list", { members: [member(A_OWNER, "owner", true)], org_id: ORG_A }],
    ["members not an array", { members: {} }],
    ["a member that is null", { members: [member(A_OWNER, "owner", true), null] }],
    ["an array instead of an object", [member(A_OWNER, "owner", true)]],
    ["null", null],
  ];
  for (const [name, body] of malformed)
    it(`refuses ${name} as invalid_response`, async () => {
      const { client } = script([{ raw: JSON.stringify(body) }]);
      expect(await code(listMembers(client))).toBe("200 invalid_response");
    });

  it("passes a problem through", async () => {
    const { client } = script([{ status: 403, body: { code: "csrf_failed" } }]);
    expect(await code(listMembers(client))).toBe("403 csrf_failed");
  });
});

describe("PUT /v1/members/{user_id}/role", () => {
  it("sends the role only, as a write with the CSRF token, and reads the member back", async () => {
    const { client, sent } = script([{ body: member(A_VIEWER, "approver", false, "Viewer A") }]);
    expect(await setMemberRole(client, A_VIEWER, "approver")).toEqual(
      member(A_VIEWER, "approver", false, "Viewer A"),
    );
    expect(sent).toHaveLength(1);
    expect(sent[0]?.method).toBe("PUT");
    expect(sent[0]?.path).toBe(`/v1/members/${A_VIEWER}/role`);
    expect(sent[0]?.body).toBe('{"role":"approver"}');
    expect(sent[0]?.headers.get("X-CSRF-Token")).toBe("c");
    expect(sent[0]?.headers.get("Content-Type")).toBe("application/json");
  });

  it("keeps the id in its path segment", async () => {
    const { client, sent } = script([{ status: 400, body: { code: "validation_failed" } }]);
    expect(await code(setMemberRole(client, "a/../b?x=1#y", "viewer"))).toBe(
      "400 validation_failed",
    );
    expect(sent[0]?.path).toBe("/v1/members/a%2F..%2Fb%3Fx%3D1%23y/role");
  });

  it("never sends a dot segment or an empty id", async () => {
    for (const id of ["", ".", ".."]) {
      const { client, sent } = script([]);
      await expect(setMemberRole(client, id, "viewer")).rejects.toThrow();
      expect(sent).toHaveLength(0);
    }
  });

  it("an answer about another member, or of another shape, is invalid_response", async () => {
    const answers = [
      member(B_OWNER, "approver"),
      { ...member(A_VIEWER, "approver"), extra: 1 },
      member(A_VIEWER, "root"),
      { members: [member(A_VIEWER, "approver")] },
    ];
    for (const body of answers) {
      const { client } = script([{ body }]);
      expect(await code(setMemberRole(client, A_VIEWER, "approver"))).toBe("200 invalid_response");
    }
  });

  it("passes the problems of the route through with their status", async () => {
    for (const [status, c] of [
      [409, "last_owner"],
      [403, "insufficient_role"],
      [404, "not_found"],
      [400, "validation_failed"],
    ] as const) {
      const { client } = script([{ status, body: { code: c } }]);
      expect(await code(setMemberRole(client, A_OWNER, "viewer"))).toBe(`${status} ${c}`);
    }
  });
});

describe("createMembersApi binds both calls to one client", () => {
  it("lists and sets through the same client, never naming an org", async () => {
    const { client, sent } = script([
      { body: { members: [member(A_OWNER, "owner", true)] } },
      { body: member(A_OWNER, "admin", true) },
    ]);
    const api = createMembersApi(client);
    await api.listMembers();
    expect(await api.setMemberRole(A_OWNER, "admin")).toEqual(member(A_OWNER, "admin", true));
    for (const s of sent) {
      expect(s.path).not.toContain(ORG_A);
      expect(s.body ?? "").not.toMatch(/org/);
    }
  });
});
