// REAL POSTGRES. ADR-020 §10 (amendment A3), migration 0150: a generic snapshot carries the key
// `undo` exactly when its action is an undo, naming that same original and the original's snapshot
// hash; a cms_post undo keeps its own schema and is not concerned. Two tenants (rule 16).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { actionSnapshots, withOrg } from "../src/index.js";
import { hex } from "./action-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "./pg.js";
import { type Action, type UndoTenant, undoFixtures } from "./undo-fixtures.js";

/** The Postgres error code and message under a driver error, or null. */
const pgError = (e: unknown): { code: string; message: string } | null => {
  for (let x: unknown = e; x instanceof Error; x = x.cause) {
    const code = (x as { code?: unknown }).code;
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return { code, message: x.message };
  }
  return null;
};

describePg("the undo key of a generic snapshot (0150, real Postgres)", () => {
  let pgx: FreshPostgres;
  const fx = undoFixtures(() => pgx);
  const ten = {} as Record<"A" | "B", UndoTenant>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    ten.A = await fx.undoTenant("SkA");
    ten.B = await fx.undoTenant("SkB");
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** A delegated undo row of `o` (no snapshot yet), of the original's scope. */
  const undoOf = async (t: UndoTenant, o: Action): Promise<Action> => {
    const k = fx.key("gu");
    return withOrg(pgx.app, t.org, (tx) =>
      fx.insertDelegated(tx, t, k, {
        type: "notion.archive_page",
        undoesActionId: o.id,
        policyDecision: "REQUIRE_APPROVAL",
      }),
    );
  };
  const block = (o: Action, over: Record<string, unknown> = {}) => ({
    undoes_action_id: o.id,
    original_snapshot_hash: o.snapshotHash,
    target_state: { object_id: "0f1e2d3c-4b5a-4978-8695-a4b3c2d1e0f9@2027-03-04T10:00:00.000Z", object_status: "active" }, // prettier-ignore
    ...over,
  });
  /** Inserts a snapshot row for `a`; the error code and message, or "ok". */
  const store = async (
    t: UndoTenant,
    a: Action,
    content: Record<string, unknown>,
  ): Promise<string> => {
    try {
      await withOrg(pgx.app, t.org, (tx) =>
        tx.insert(actionSnapshots).values({
          orgId: t.org,
          actionId: a.id,
          schemaVersion: String(content.schema),
          content,
          hash: hex(`content:${a.id}:${JSON.stringify(content)}`),
        }),
      );
      return "ok";
    } catch (e) {
      const p = pgError(e);
      if (p === null) throw e;
      return `${p.code}: ${p.message}`;
    }
  };
  const generic = (undo?: unknown) => ({
    schema: "levyrail.action.v1",
    action_type: "notion.archive_page",
    ...(undo === undefined ? {} : { undo }),
  });

  describe.each(["A", "B"] as const)("in org %s", (name) => {
    it("a forward action's snapshot never carries the key; without it, it is stored", async () => {
      const t = ten[name];
      const withKey = await fx.delegated(t);
      expect(await store(t, withKey, generic(block(withKey)))).toMatch(
        /^23514: .*only an undo's snapshot carries the key undo/,
      );
      const plain = await fx.delegated(t);
      expect(await store(t, plain, generic())).toBe("ok");
    });

    it("an undo's snapshot names its own original and that original's hash; nothing else is stored", async () => {
      const t = ten[name];
      const other = await fx.delegated(t, {}, "succeeded");
      // One original per case: a stored undo row is live and holds its original (0146).
      const cases: [(o: Action) => unknown, RegExp][] = [
        [() => undefined, /names its own original/],
        [() => null, /names its own original/],
        [() => "x", /names its own original/],
        [() => block(other), /names its own original/],
        [(o) => block(o, { undoes_action_id: o.id.toUpperCase() }), /names its own original/],
        [
          (o) => block(o, { original_snapshot_hash: other.snapshotHash }),
          /original's snapshot hash/,
        ],
        [(o) => block(o, { original_snapshot_hash: undefined }), /original's snapshot hash/],
        [(o) => block(o, { original_snapshot_hash: null }), /original's snapshot hash/],
        [() => ({}), /names its own original/],
        [() => [], /names its own original/],
      ];
      for (const [make, msg] of cases) {
        const o = await fx.delegated(t, {}, "succeeded");
        const undo = await undoOf(t, o);
        const u = make(o);
        const got = await store(t, undo, u === undefined ? generic() : { ...generic(), undo: u });
        expect(got.startsWith("23514: ")).toBe(true);
        expect(got).toMatch(msg);
      }
      const o = await fx.delegated(t, {}, "succeeded");
      const undo = await undoOf(t, o);
      expect(await store(t, undo, generic(block(o)))).toBe("ok");
    });

    it("the rule follows the action row too: a generic undo cannot leave it by naming another schema in its content", async () => {
      const t = ten[name];
      const o = await fx.delegated(t, {}, "succeeded");
      const undo = await undoOf(t, o);
      expect(await store(t, undo, { schema: "levyrail.cms_unpublish.v1" })).toMatch(
        /^23514: .*names its own original/,
      );
      // And a forward action whose row is generic cannot carry the key under another schema.
      const forward = await fx.delegated(t);
      expect(await store(t, forward, { schema: "other", undo: block(o) })).toMatch(
        /^23514: .*only an undo's snapshot carries the key undo/,
      );
    });
  });

  // A real cross-org original cannot be built (0146 refuses it at the undo row's insert), so this
  // is B's undo naming A's original id in its block: refused at the id, before any hash is read.
  it("two orgs: an undo of B cannot name A's original in its block", async () => {
    const a = await fx.delegated(ten.A, {}, "succeeded");
    const b = await fx.delegated(ten.B, {}, "succeeded");
    const undo = await undoOf(ten.B, b);
    expect(await store(ten.B, undo, generic(block(a)))).toMatch(/^23514: .*names its own original/);
    expect(await store(ten.B, undo, generic(block(b)))).toBe("ok");
  });

  it("a cms_post undo keeps its own schema and is not concerned", async () => {
    const t = ten.A;
    const o = await fx.cmsOriginal(t, "SUCCEEDED");
    const undo = await fx.cmsUndo(t, o);
    expect(await store(t, undo, { schema: "levyrail.cms_unpublish.v1", undoes_action_id: o.id })).toBe("ok"); // prettier-ignore
  });
});
