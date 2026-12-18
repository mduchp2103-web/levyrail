// ADR-026 §2.5 and AC-V12: only the version check's own error is a `409`. A serialization failure
// (`40001`), a deadlock (`40P01`) or any other error from the insert is the generic failure, never
// a conflict: the person has not learned that the policy changed. The real conflict and the real
// locks are tested in policy-put.test.ts and packages/db; here the insert is made to fail.
import { randomUUID } from "node:crypto";
import { insertPolicyVersionIf, policies } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/index.js";
import { PEPPER, call, setupActions } from "./actions-harness.js";

vi.mock("@levyrail/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@levyrail/db")>();
  return { ...actual, insertPolicyVersionIf: vi.fn(actual.insertPolicyVersionIf) };
});

let t: Awaited<ReturnType<typeof setupActions>>;
let app: ReturnType<typeof createApp>;
beforeEach(async () => {
  t = await setupActions();
  vi.mocked(insertPolicyVersionIf).mockClear();
  app = createApp({
    db: t.db,
    apiKey: { pepper: PEPPER },
    logger: { error: () => undefined },
  });
});
afterEach(async () => {
  await t.client.close();
});

const doc = {
  schema: "levyrail.policy.v1",
  default: "REQUIRE_APPROVAL",
  rules: [{ id: "allow-1", effect: "ALLOW", when: { action_type: ["cms.publish_post"] } }],
};
const publish = async () => {
  // The harness user holds a role below admin; the publisher is made an admin of org A.
  const [personId, userId] = [randomUUID(), randomUUID()];
  await t.db.execute(
    sql`insert into people (id, email) values (${personId}::uuid, ${`admin-${personId}@example.com`})`,
  );
  await t.db.execute(
    sql`insert into users (id, org_id, display_name, person_id, role) values (${userId}::uuid, ${t.A.org}::uuid, 'admin', ${personId}::uuid, 'admin')`,
  );
  const key = await t.key(t.A.org, ["policies:write", "actions:read"], { userId });
  return call(app, "PUT", "/v1/policy", key, { if_version: null, document: doc });
};
const written = async () => (await t.db.select().from(policies)).length;

describe("AC-V12: a failure that is not the version check is never a 409", () => {
  for (const code of ["40001", "40P01", "XX000"]) {
    it(`a database error ${code} is a 5xx and writes nothing`, async () => {
      vi.mocked(insertPolicyVersionIf).mockImplementationOnce(() =>
        Promise.reject(Object.assign(new Error("could not serialize access"), { code })),
      );
      const res = await publish();
      expect(res.status).toBeGreaterThanOrEqual(500);
      expect(res.status).not.toBe(409);
      expect(JSON.stringify(await res.json())).not.toContain("policy_version_conflict");
      expect(await written()).toBe(0);
    });
  }

  it("an error that only says conflict in its message is not a 409 either", async () => {
    vi.mocked(insertPolicyVersionIf).mockImplementationOnce(() =>
      Promise.reject(new Error("policy_version_conflict")),
    );
    const res = await publish();
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(await written()).toBe(0);
  });
});
