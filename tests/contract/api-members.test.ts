// Roles and members (ADR-017; docs/api-spec-v1.md §6.3b; interface #278 7627418165): the four roles,
// the member shapes, `user.role` of the session and the two `planned` routes, the same in the
// contracts, the OpenAPI document and the spec.
import {
  MEMBER_ROLES,
  Member,
  MemberRole,
  MembersResponse,
  SessionResponse,
  SetMemberRoleRequest,
  SwitchClientResponse,
} from "../../packages/contracts/src/api/index.js";
import { describe, expect, it } from "vitest";
import { loadDoc, loadSpec, specTable } from "./doc.js";

const U1 = "01900000-0000-7000-8000-0000000000a1";
const U2 = "01900000-0000-7000-8000-0000000000a2";
const member = (over: Record<string, unknown> = {}) => ({
  user_id: U1,
  display_name: "Ada",
  role: "owner",
  you: true,
  ...over,
});
const session = (user: Record<string, unknown>) => ({
  user: { id: U1, display_name: null, email: "ada@example.com", ...user },
  org: { id: U2, name: "Client A1" },
  expires_at: "2026-12-11T20:00:00Z",
  locked: false,
});
type Responses = Record<string, { description?: string }>;
type Op = { responses: Responses } & Record<string, unknown>;
const op = (path: string, method: string) =>
  (loadDoc().paths[path] as Record<string, Op> | undefined)?.[method];

describe("roles (ADR-017 §2.1)", () => {
  it("are exactly the four, from least to most, and nothing else", () => {
    expect([...MEMBER_ROLES]).toEqual(["viewer", "approver", "admin", "owner"]);
    for (const r of MEMBER_ROLES) expect(MemberRole.safeParse(r).success, r).toBe(true);
    for (const bad of ["Owner", "member", "", null, 1])
      expect(MemberRole.safeParse(bad).success, String(bad)).toBe(false);
  });

  it("a member is strict, its name may be null, and it has no e-mail address", () => {
    expect(Member.safeParse(member()).error).toBeUndefined();
    expect(Member.safeParse(member({ display_name: null })).success).toBe(true);
    expect(Member.safeParse(member({ email: "ada@example.com" })).success).toBe(false);
    expect(Member.safeParse(member({ org_id: U2 })).success).toBe(false);
    expect(Member.safeParse(member({ role: "superuser" })).success).toBe(false);
    expect(Member.safeParse(member({ user_id: "u1" })).success).toBe(false);
  });

  it("the list has exactly one `you` and lists a member once", () => {
    const two = [member(), member({ user_id: U2, role: "viewer", you: false })];
    expect(MembersResponse.safeParse({ members: two }).error).toBeUndefined();
    expect(MembersResponse.safeParse({ members: [member({ you: false })] }).success).toBe(false);
    expect(MembersResponse.safeParse({ members: [member(), member()] }).success).toBe(false);
    expect(MembersResponse.safeParse({ members: [] }).success).toBe(false);
    expect(MembersResponse.safeParse({ members: two, more: false }).success).toBe(false);
  });

  it("setting a role takes the role only: no org, no user, no unknown role", () => {
    for (const role of MEMBER_ROLES)
      expect(SetMemberRoleRequest.safeParse({ role }).success).toBe(true);
    expect(SetMemberRoleRequest.safeParse({}).success).toBe(false);
    expect(SetMemberRoleRequest.safeParse({ role: "root" }).success).toBe(false);
    expect(SetMemberRoleRequest.safeParse({ role: "admin", org_id: U2 }).success).toBe(false);
    expect(SetMemberRoleRequest.safeParse({ role: "admin", user_id: U1 }).success).toBe(false);
  });

  it("the session and the switch answer carry `user.role`, optional until the route sends it", () => {
    expect(SessionResponse.safeParse(session({})).error).toBeUndefined();
    expect(SessionResponse.safeParse(session({ role: "approver" })).error).toBeUndefined();
    expect(SessionResponse.safeParse(session({ role: "boss" })).success).toBe(false);
    expect(SessionResponse.safeParse({ ...session({}), role: "owner" }).success).toBe(false);
    const sw = { ...session({ role: "viewer" }), csrf_token: "a".repeat(32) };
    expect(SwitchClientResponse.safeParse(sw).error).toBeUndefined();
    expect(SwitchClientResponse.safeParse({ ...sw, user: { ...sw.user, role: 2 } }).success).toBe(
      false,
    );
  });
});

describe("the member routes in the OpenAPI document", () => {
  it("are two planned dashboard operations of a session, and nothing else on their paths", () => {
    const list = op("/v1/members", "get");
    const set = op("/v1/members/{user_id}/role", "put");
    expect(list?.["operationId"]).toBe("listMembers");
    expect(set?.["operationId"]).toBe("setMemberRole");
    for (const o of [list, set]) {
      expect(o?.["x-levyrail-status"]).toBe("planned");
      expect(o?.["x-levyrail-audience"]).toBe("dashboard");
      expect(o?.["x-levyrail-kind"]).toBe("session");
      expect(o?.["security"]).toEqual([{ sessionCookie: [] }]);
      // the read lists the org's people, so it asks for the CSRF token too (as §6.3a)
      expect(JSON.stringify(o?.["parameters"])).toContain('"X-CSRF-Token"');
    }
    expect(Object.keys(loadDoc().paths["/v1/members"] ?? {})).toEqual(["get"]);
    expect(Object.keys(loadDoc().paths["/v1/members/{user_id}/role"] ?? {})).toEqual(["put"]);
    expect(JSON.stringify(list?.responses)).toContain('"#/components/schemas/MembersResponse"');
    expect(JSON.stringify(set?.["requestBody"])).toContain(
      '"#/components/schemas/SetMemberRoleRequest"',
    );
    expect(JSON.stringify(set?.responses["200"])).toContain('"#/components/schemas/Member"');
  });

  it("say who is refused, and the role change says insufficient_role, the 404 and last_owner", () => {
    const list = op("/v1/members", "get");
    const set = op("/v1/members/{user_id}/role", "put");
    for (const o of [list, set])
      for (const code of [
        "csrf_failed",
        "wrong_principal_kind",
        "session_required",
        "account_locked",
      ])
        expect(o?.responses["403"]?.description, code).toContain(code);
    // a viewer may read the list: its 403 is never a role
    expect(list?.responses["403"]?.description).not.toContain("insufficient_role");
    expect(set?.responses["403"]?.description).toContain("insufficient_role");
    expect(set?.responses["404"]?.description).toContain("not_found");
    expect(set?.responses["409"]?.description).toContain("last_owner");
    expect(set?.responses["400"]?.description).toContain("validation_failed");
  });

  it("the setMemberRole 404 names a user with no person; the Slack callback may say insufficient_role", () => {
    const set = op("/v1/members/{user_id}/role", "put");
    expect(set?.responses["404"]?.description).toContain("a user with no person");
    const cb = op("/v1/chat/slack/install/callback", "get");
    expect(JSON.stringify(cb?.responses)).toContain("insufficient_role");
  });

  it("the problem names `required_role` for an insufficient_role", () => {
    const problem = loadDoc().components.schemas["Problem"] as
      { properties: Record<string, { description?: string }> } | undefined;
    expect(problem?.properties["required_role"]?.description).toContain("insufficient_role");
  });
});

describe("the spec (§6.3b and the index)", () => {
  const spec = loadSpec();
  const flat = spec.replace(/\s+/g, " ");

  it("lists both routes as planned, session only, in the index", () => {
    const rows = specTable(spec, "## 2. Endpoint index").map((r) => r.slice(0, 4).join(" | "));
    expect(rows).toContain("`GET /v1/members` | session | – | `planned`");
    expect(rows).toContain("`PUT /v1/members/{user_id}/role` | session | – | `planned`");
  });

  it("gives the minimum role of each member route and points to ADR-017 §2.2 for the rest", () => {
    const rows = specTable(spec, "### 6.3b Roles and members (ADR-017, `planned`)").filter((r) =>
      /^`(GET|PUT) /.test(r[0] ?? ""),
    );
    expect(rows.map((r) => [r[0], r[1]])).toEqual([
      ["`GET /v1/members`", "`viewer`"],
      ["`PUT /v1/members/{user_id}/role`", "`owner`"],
    ]);
    const section = spec.slice(spec.indexOf("### 6.3b "), spec.indexOf("### 6.4 "));
    const text = section.replace(/\s+/g, " ");
    for (const s of [
      "the table of ADR-017 §2.2",
      "needs `owner`",
      "scope → **role** → body → route",
      "`403 insufficient_role`",
      "`409 last_owner`",
      "`403 wrong_principal_kind`",
      "`403 session_required`",
      "No e-mail address.",
    ])
      expect(text, s).toContain(s);
  });

  it("names insufficient_role (403) and last_owner (409) in the codes of §6.3b", () => {
    const rows = specTable(spec, "### 6.3b Roles and members (ADR-017, `planned`)");
    const byCode = new Map(rows.map((r) => [r[0] ?? "", [r[1], r[2]]]));
    expect(byCode.get("`insufficient_role`")).toEqual(["403", "no"]);
    expect(byCode.get("`last_owner`")).toEqual(["409", "no"]);
    expect(flat).toContain("`required_role` (for `insufficient_role`, §6.3b)");
  });

  it("answers an owner who is not the account's holder with not_account_holder, not a role", () => {
    const rows = specTable(spec, "### 6.3b Roles and members (ADR-017, `planned`)");
    const byCode = new Map(rows.map((r) => [r[0] ?? "", [r[1], r[2]]]));
    expect(byCode.get("`not_account_holder`")).toEqual(["403", "no"]);
    expect(flat).toContain("is `403 not_account_holder`");
    // §4.15's closed list of the Slack callback's codes names it too
    const slack = spec.slice(spec.indexOf("### 4.15 "), spec.indexOf("### 4.16 "));
    expect(slack.replace(/\s+/g, " ")).toContain("`insufficient_role` (`planned`, ADR-017 §2.2");
    expect(flat).toContain(
      "The sign-in answer (`POST /v1/auth/magic-link/verify`, §6.2) carries no role",
    );
  });

  it("says a missing `user.role` is unknown, never `owner`", () => {
    expect(flat).toContain("a client treats a missing `role` as unknown, never as `owner`");
  });
});
