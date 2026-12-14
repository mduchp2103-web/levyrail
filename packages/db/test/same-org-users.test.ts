// Escape found in LEV-004b-2 (docs/escapes.md): check_refs_same_org let a user of ANOTHER org
// through whenever the row's org had no parent (NULL in `ref_org = parent_org_id` made the whole
// condition NULL, and IF NULL never raises). Runs as owner on PGlite: the trigger must hold
// without row-level security. Two tenants without a parent, plus an agency case that stays allowed.
import { beforeAll, describe, expect, it } from "vitest";
import { type Db, apiKeys, approvals, users } from "../src/index.js";
import { T0, type Tenant, action, failure, hex, tenant, workflow } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { first, freshPglite } from "./pglite.js";

let db: Db;
let A: Tenant;
let B: Tenant;

beforeAll(async () => {
  ({ db } = await freshPglite());
  A = await tenant(db, "A", 2);
  B = await tenant(db, "B", 2);
});

describe("a user of another org is refused even when the row's org has no parent", () => {
  it("api_keys.user_id", async () => {
    expect(
      await failure(
        db.insert(apiKeys).values({
          orgId: A.org,
          secretHash: hex("k"),
          createdAt: T0,
          prefix: "lr_test_xxxxxxxx",
          scopes: ["approvals:decide"],
          userId: B.user,
        }),
      ),
    ).toMatch(/cross-tenant reference: user_id/);
  });

  it("approvals.approver_user_id", async () => {
    const w = await workflow(db, A, "w");
    const a = await action(db, A, w, "a", "c");
    expect(
      await failure(
        db.insert(approvals).values({
          orgId: A.org,
          actionId: a.id,
          decision: "approve",
          approverUserId: B.user,
          snapshotHash: hex("c"),
          decidedAt: T0,
        }),
      ),
    ).toMatch(/cross-tenant reference: approver_user_id/);
  });

  it("an agency user may not act for its client, nor may a sibling client's user", async () => {
    const agency = await createOrg(db, "Agency", "platform");
    const c1 = await createOrg(db, "C1", "seller", agency);
    const c2 = await createOrg(db, "C2", "seller", agency);
    const T1 = await tenant(db, "T1", 1, c1);
    const T2 = await tenant(db, "T2", 1, c2);
    const agencyUser = first(
      await db.insert(users).values({ orgId: agency, displayName: "Agency approver" }).returning(),
    ).id;
    const base = {
      orgId: T1.org,
      secretHash: hex("k2"),
      createdAt: T0,
      scopes: ["approvals:decide"],
    };
    expect(
      await failure(
        db.insert(apiKeys).values({ ...base, prefix: "lr_test_yyyyyyyy", userId: agencyUser }),
      ),
    ).toMatch(/cross-tenant reference: user_id/);
    expect(
      await failure(
        db.insert(apiKeys).values({ ...base, prefix: "lr_test_zzzzzzzz", userId: T2.user }),
      ),
    ).toMatch(/cross-tenant reference: user_id/);
  });

  it("approvals follow the same rule: agency user no, sibling client user no, child user on the agency no", async () => {
    const agency = await createOrg(db, "Agency2", "platform");
    const c1 = await createOrg(db, "D1", "seller", agency);
    const c2 = await createOrg(db, "D2", "seller", agency);
    const T1 = await tenant(db, "U1", 1, c1);
    const T2 = await tenant(db, "U2", 1, c2);
    const agencyUser = first(
      await db.insert(users).values({ orgId: agency, displayName: "Agency approver" }).returning(),
    ).id;
    const w = await workflow(db, T1, "w1");
    const a = await action(db, T1, w, "a1", "c1");
    const approval = (approverUserId: string) =>
      db.insert(approvals).values({
        orgId: T1.org,
        actionId: a.id,
        decision: "approve",
        approverUserId,
        snapshotHash: hex("c1"),
        decidedAt: T0,
      });
    expect(await failure(approval(T2.user))).toMatch(/cross-tenant reference: approver_user_id/);
    expect(await failure(approval(agencyUser))).toMatch(/cross-tenant reference: approver_user_id/);
    // A client's user never acts on the agency's own rows.
    expect(
      await failure(
        db.insert(apiKeys).values({
          orgId: agency,
          secretHash: hex("k3"),
          createdAt: T0,
          prefix: "lr_test_wwwwwwww",
          scopes: ["approvals:decide"],
          userId: T1.user,
        }),
      ),
    ).toMatch(/cross-tenant reference: user_id/);
  });
});
