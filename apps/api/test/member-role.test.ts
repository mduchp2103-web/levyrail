// ADR-017 §2.2: the order of the roles and the answer below the minimum. Pure: no database.
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { type MemberRole, requireRole, roleAtLeast } from "../src/auth/member-role.js";

const ROLES: MemberRole[] = ["viewer", "approver", "admin", "owner"];

describe("roleAtLeast", () => {
  it("is the order viewer < approver < admin < owner, for every pair", () => {
    for (const [i, role] of ROLES.entries())
      for (const [j, least] of ROLES.entries())
        expect([role, least, roleAtLeast(role, least)]).toEqual([role, least, i >= j]);
  });

  it("anything that is not one of the four roles is never enough, not even for viewer", () => {
    for (const bad of [
      "",
      "root",
      "ADMIN",
      "toString",
      "__proto__",
      "constructor",
      "hasOwnProperty",
    ])
      for (const least of ROLES)
        expect([bad, least, roleAtLeast(bad, least)]).toEqual([bad, least, false]);
  });
});

describe("requireRole", () => {
  const run = async (role: string, least: MemberRole) => {
    const app = new Hono();
    app.get("/x", (c) => requireRole(c, role, least) ?? c.text("ok"));
    return app.request("/x");
  };

  it("lets a role that is enough through", async () => {
    expect((await run("owner", "admin")).status).toBe(200);
    expect((await run("admin", "admin")).status).toBe(200);
  });

  it("answers 403 insufficient_role naming the least role, as a problem", async () => {
    const r = await run("approver", "admin");
    expect(r.status).toBe(403);
    expect(r.headers.get("Content-Type")).toBe("application/problem+json");
    expect(await r.json()).toMatchObject({
      code: "insufficient_role",
      status: 403,
      retryable: false,
      required_role: "admin",
    });
  });
});
