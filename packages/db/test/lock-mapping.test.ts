// The TypeScript side of migration 0043 fails closed: only a plain `false` from the database
// means "not locked". Stub databases, two tenants; the real functions are covered by
// lock-sign-in.pg.test.ts.
import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { type Db, resolveSession, verifyApiKey } from "../src/index.js";

const pepper = "test-pepper-test-pepper-test-pepper-0123";
const secret = "s".repeat(43);
const orgs = {
  A: "00000000-0000-4000-8000-00000000000a",
  B: "00000000-0000-4000-8000-00000000000b",
};
const stub = (row: Record<string, unknown>) =>
  ({ execute: () => Promise.resolve({ rows: [row] }) }) as unknown as Db;

const keyRow = (org: string, extra: Record<string, unknown>) => ({
  id: "k1",
  org_id: org,
  secret_hash: createHmac("sha256", pepper).update(secret, "utf8").digest("hex"),
  scopes: ["actions:read"],
  revoked_at: null,
  agent_id: null,
  user_id: null,
  ...extra,
});
const sessionRow = (org: string, extra: Record<string, unknown>) => ({
  org_id: org,
  user_id: "u",
  person_id: "p",
  created_at: new Date(0),
  expires_at: new Date(1),
  revoked_at: null,
  active: true,
  ...extra,
});
const verify = (org: string, extra: Record<string, unknown>) =>
  verifyApiKey(stub(keyRow(org, extra)), `lr_test_abcdefgh_${secret}`, { pepper });
const resolve = (org: string, extra: Record<string, unknown>) =>
  resolveSession(stub(sessionRow(org, extra)), "00000000-0000-4000-8000-000000000001", "h");

describe("account lock mapping (0043): anything but a plain false is locked", () => {
  it.each([
    ["null", { locked: null }],
    ["a missing column", {}],
    ["a string", { locked: "f" }],
    ["true", { locked: true }],
  ])("%s → locked, for a key and for a session, in either tenant", async (_name, extra) => {
    for (const org of [orgs.A, orgs.B]) {
      expect(await verify(org, extra)).toMatchObject({ orgId: org, locked: true });
      expect(await resolve(org, extra)).toMatchObject({ orgId: org, locked: true });
    }
  });

  it("false → the property is absent, for a key and for a session, in either tenant", async () => {
    for (const org of [orgs.A, orgs.B]) {
      const key = await verify(org, { locked: false });
      expect(key.orgId).toBe(org);
      expect(key).not.toHaveProperty("locked");
      const session = await resolve(org, { locked: false });
      expect(session?.orgId).toBe(org);
      expect(session).not.toHaveProperty("locked");
    }
  });
});
