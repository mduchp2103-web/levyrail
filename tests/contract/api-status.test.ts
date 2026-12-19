// LEV-014: the public status of an action and the list of actions (docs/api-spec-v1.md §3.1,
// §4.8, §4.9). Every negative case changes one part of a valid example, so it can only fail for
// the reason its name gives.
import {
  ActionStatusV1,
  ListActionsQuery,
  ListActionsResponse,
} from "../../packages/contracts/src/api/index.js";
import { AUTHORIZATION_STATUSES, EXECUTION_STATUSES, VERIFICATION_STATUSES } from "@levyrail/db";
import { describe, expect, it } from "vitest";

const ID = "01900000-0000-7000-8000-000000000000";
const ID2 = "01900000-0000-7000-8000-000000000001";
const T = "2026-12-10T10:00:00Z";
const HASH = "a".repeat(64);

interface Parser {
  safeParse(value: unknown): { success: boolean };
}
const ok = (schema: Parser, value: unknown) => schema.safeParse(value).success;
const without = (o: object, field: string) =>
  Object.fromEntries(Object.entries(o).filter(([k]) => k !== field));

/** A delegated action (no site, no post, no workflow). */
const generic = {
  action_id: ID,
  type: "http.request",
  execution_mode: "delegated",
  sandbox: false,
  workflow_id: null,
  site_id: null,
  post_id: null,
  status: { authorization: "AUTHORIZED", execution: "DISPATCHING", verification: "NOT_CHECKED" },
  evidence_level: null,
  snapshot_hash: HASH,
  expires_at: T,
  closed_at: null,
  undoes: null,
  undo: null,
  undone_by: null,
};
/** A managed WordPress action of the internal demo. */
const cms = {
  ...generic,
  type: "cms.publish_post",
  execution_mode: "managed",
  workflow_id: ID2,
  site_id: ID2,
  post_id: "42",
  status: { authorization: "AUTHORIZED", execution: "SUCCEEDED", verification: "VERIFIED" },
  evidence_level: "verified",
  closed_at: T,
};

describe("action status", () => {
  const st = (over: object) => ok(ActionStatusV1, { ...generic, ...over });
  const stCms = (over: object) => ok(ActionStatusV1, { ...cms, ...over });
  const status = (over: object) => ({ ...generic.status, ...over });

  it("accepts a delegated action and a managed CMS action", () => {
    expect(st({})).toBe(true);
    expect(ok(ActionStatusV1, cms)).toBe(true);
  });

  it("is complete and strict, and names no principal", () => {
    for (const field of Object.keys(generic))
      expect(ok(ActionStatusV1, without(generic, field)), `without ${field}`).toBe(false);
    for (const field of ["org_id", "client_id", "agent_id", "user_id", "extra"])
      expect(st({ [field]: ID }), field).toBe(false);
    expect(st({ status: { ...generic.status, extra: "x" } })).toBe(false);
  });

  it("takes the three axes from the database's own lists, and nothing else", () => {
    for (const a of AUTHORIZATION_STATUSES)
      expect(st({ status: status({ authorization: a }) }), a).toBe(true);
    for (const e of EXECUTION_STATUSES)
      expect(st({ status: status({ execution: e }) }), e).toBe(true);
    for (const v of VERIFICATION_STATUSES) {
      if (v === "VERIFIED") continue; // needs evidence_level verified, tested below
      // a verification status other than NOT_CHECKED needs execution SUCCEEDED (migration 0028)
      expect(st({ status: status({ execution: "SUCCEEDED", verification: v }) }), v).toBe(true);
    }
    for (const bad of ["authorized", "DONE", "", null])
      expect(st({ status: status({ authorization: bad }) }), String(bad)).toBe(false);
    for (const bad of ["succeeded", "RUNNING", "", null])
      expect(st({ status: status({ execution: bad }) }), String(bad)).toBe(false);
    for (const bad of ["checked", "PASSED", "", null])
      expect(st({ status: status({ verification: bad }) }), String(bad)).toBe(false);
  });

  it("is verified exactly when verification is VERIFIED (rule 6: a report is never verified)", () => {
    const verified = status({ execution: "SUCCEEDED", verification: "VERIFIED" });
    expect(st({ status: verified, evidence_level: "verified" })).toBe(true);
    expect(st({ status: verified, evidence_level: "self_reported" })).toBe(false);
    expect(st({ status: verified, evidence_level: null })).toBe(false);
    const reported = status({ execution: "SUCCEEDED" });
    for (const level of [null, "self_reported", "observed"])
      expect(st({ status: reported, evidence_level: level }), String(level)).toBe(true);
    expect(st({ status: reported, evidence_level: "verified" })).toBe(false);
    expect(st({ evidence_level: "trusted" })).toBe(false);
  });

  // ADR-007 §2.8 and migration 0028 (`actions_verification_needs_execution`): verification is
  // about an executed effect, so an action that did not succeed is never checked, let alone
  // verified (the lesson of #183 and #193).
  it("never shows an action that did not succeed as verified or as checked", () => {
    for (const e of ["NOT_STARTED", "QUEUED", "DISPATCHING", "FAILED", "UNKNOWN"]) {
      for (const level of [null, "self_reported", "observed", "verified"])
        expect(
          st({ status: status({ execution: e, verification: "VERIFIED" }), evidence_level: level }),
          `${e} VERIFIED ${String(level)}`,
        ).toBe(false);
      for (const v of ["FAILED", "UNKNOWN"])
        expect(st({ status: status({ execution: e, verification: v }) }), `${e} ${v}`).toBe(false);
    }
    for (const v of ["FAILED", "UNKNOWN"])
      expect(st({ status: status({ execution: "SUCCEEDED", verification: v }) }), v).toBe(true);
  });

  it("has an evidence level only once there is an outcome, as the database derives it", () => {
    // action_evidence_level: observed needs an outcome Levyrail saw (SUCCEEDED or FAILED), a
    // customer's word can also stand on an UNKNOWN one, and nothing before an outcome.
    const allowed: Record<string, (string | null)[]> = {
      NOT_STARTED: [null],
      QUEUED: [null],
      DISPATCHING: [null],
      SUCCEEDED: [null, "self_reported", "observed"],
      FAILED: [null, "self_reported", "observed"],
      UNKNOWN: [null, "self_reported"],
    };
    for (const [execution, levels] of Object.entries(allowed))
      for (const level of [null, "self_reported", "observed"])
        expect(
          st({ status: status({ execution }), evidence_level: level }),
          `${execution} ${String(level)}`,
        ).toBe(levels.includes(level));
  });

  it("has site and post together or neither, and a CMS action is managed", () => {
    expect(stCms({ site_id: null })).toBe(false);
    expect(stCms({ post_id: null })).toBe(false);
    expect(st({ site_id: ID2 })).toBe(false);
    expect(st({ post_id: "42" })).toBe(false);
    expect(stCms({ workflow_id: null })).toBe(true); // a workflow is optional
    expect(stCms({ site_id: "not-a-uuid" })).toBe(false);
    expect(stCms({ workflow_id: "not-a-uuid" })).toBe(false);
    expect(stCms({ post_id: "" })).toBe(false);
    expect(stCms({ post_id: "x".repeat(255) })).toBe(true);
    expect(stCms({ post_id: "x".repeat(256) })).toBe(false);
    expect(stCms({ execution_mode: "delegated" })).toBe(false); // actions_cms_post_managed
    expect(st({ execution_mode: "managed" })).toBe(true); // a generic action may be managed
    expect(st({ execution_mode: "robot" })).toBe(false);
  });

  it("answers in UTC with a UUID, a 64-hex hash and a type of the form <domain>.<verb>", () => {
    expect(st({ expires_at: "2026-12-10T17:00:00+07:00" })).toBe(false);
    expect(st({ closed_at: "2026-12-10T17:00:00+07:00" })).toBe(false);
    expect(st({ closed_at: T })).toBe(true);
    expect(st({ action_id: "x" })).toBe(false);
    expect(st({ snapshot_hash: "abc" })).toBe(false);
    expect(st({ snapshot_hash: "A".repeat(64) })).toBe(false);
    for (const type of ["Publish", "cms.", "a.b.c", ""]) expect(st({ type }), type).toBe(false);
    expect(st({ type: "custom.send_invoice_email" })).toBe(true);
  });
});

describe("list of actions", () => {
  const q = (over: object) => ok(ListActionsQuery, over);

  it("takes optional filters from the closed lists and the open action type", () => {
    expect(q({})).toBe(true);
    expect(q({ authorization_status: "PENDING", execution_status: "UNKNOWN" })).toBe(true);
    expect(q({ verification_status: "NOT_CHECKED", type: "http.request" })).toBe(true);
    expect(q({ execution_mode: "delegated" })).toBe(true);
    for (const bad of [
      { authorization_status: "pending" },
      { execution_status: "X" },
      { type: "Http" },
      { execution_mode: "robot" },
    ])
      expect(q(bad), JSON.stringify(bad)).toBe(false);
  });

  it("takes a limit of 1 to 100 written as plain digits, and a bounded cursor", () => {
    for (const good of ["1", "25", "100"]) expect(q({ limit: good }), good).toBe(true);
    for (const bad of ["0", "101", "-1", "1.5", "1e1", " 5", "05", "", "abc"])
      expect(q({ limit: bad }), bad).toBe(false);
    expect(q({ cursor: "abc_DEF-123" })).toBe(true);
    expect(q({ cursor: "x".repeat(512) })).toBe(true);
    for (const bad of ["", "x".repeat(513), "a b", "a\nb"])
      expect(q({ cursor: bad }), JSON.stringify(bad)).toBe(false);
  });

  it("takes no tenant or unknown filter: the scope comes from the key", () => {
    for (const field of ["org_id", "client_id", "agent_id", "user_id", "site_id", "extra"])
      expect(q({ [field]: ID }), field).toBe(false);
  });

  const page = { data: [generic, cms], next_cursor: "abc" };
  it("answers a page of statuses with a cursor or null at the end", () => {
    expect(ok(ListActionsResponse, page)).toBe(true);
    expect(ok(ListActionsResponse, { data: [], next_cursor: null })).toBe(true);
    expect(ok(ListActionsResponse, { ...page, next_cursor: "" })).toBe(false);
    expect(ok(ListActionsResponse, without(page, "next_cursor"))).toBe(false);
    expect(ok(ListActionsResponse, { ...page, extra: 1 })).toBe(false);
    expect(ok(ListActionsResponse, { ...page, data: [{ ...generic, org_id: ID }] })).toBe(false);
    expect(
      ok(ListActionsResponse, { ...page, data: [{ ...generic, evidence_level: "verified" }] }),
    ).toBe(false);
  });
});
