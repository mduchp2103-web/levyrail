// ADR-020 §2.4: an undo's snapshot carries the original it reverses, the original's snapshot hash
// and the target's last known state, bound by the hash (rule 4); every other snapshot has no such
// key and hashes as it always did. Two tenants where an id is involved.
import { jcs } from "@levyrail/contracts";
import { describe, expect, it } from "vitest";
import {
  type ActionSnapshotInput,
  SnapshotError,
  type UndoOfSnapshot,
  actionSnapshot,
} from "../src/index.js";

const ORG_A = "0193a000-0000-7000-8000-00000000000a";
const ORG_B = "0193a000-0000-7000-8000-00000000000b";
const AGENT_A = "0193a000-0000-7000-8000-0000000000a1";
const AGENT_B = "0193a000-0000-7000-8000-0000000000b1";
const ORIGINAL_A = "0193a000-0000-7000-8000-0000000000c1";
const ORIGINAL_B = "0193a000-0000-7000-8000-0000000000c2";
const PAGE = "0f1e2d3c-4b5a-4978-8695-a4b3c2d1e0f9";
/** The hash of `base()` before `undo` existed (snapshot-vat.test.ts): it must never change. */
const HASH_WITHOUT_UNDO = "9c3c7bcdf1665d1cf7146e166936b6fe13805cfd586ef0eaff21c1e7d51d6b90";

const base = (over: Partial<ActionSnapshotInput> = {}): ActionSnapshotInput => ({
  action_type: "http.request",
  execution_mode: "delegated",
  org_id: ORG_A,
  agent_id: AGENT_A,
  payload_schema: "levyrail.http_request.v1",
  payload: {
    method: "POST",
    url: "https://api.example.com/v1/orders",
    summary: "Create order 1234",
    verification: {
      check: "http_check",
      url: "https://shop.example.com/orders/1234",
      expect: { status: 200 },
    },
  },
  target: { host: "api.example.com", url: "https://api.example.com/v1/orders" },
  estimate: {
    state: "known",
    amount_micros: "250000",
    currency: "USD",
    basis: "customer_estimate",
  },
  expires_at: "2026-12-10T10:00:00.000Z",
  ...over,
});
const undo = (over: Record<string, unknown> = {}): UndoOfSnapshot => ({
  undoes_action_id: ORIGINAL_A,
  original_snapshot_hash: "a".repeat(64),
  target_state: { object_id: `${PAGE}@2026-12-10T09:58:00.000Z`, object_status: "active" },
  summary: "Wrong page",
  ...over,
});
const code = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    if (e instanceof SnapshotError) return `${e.code}:${e.field}`;
    throw e;
  }
  throw new Error("expected an error");
};

describe("actionSnapshot of an undo", () => {
  it("without an undo the snapshot has no `undo` key and the hash is what it was", () => {
    const { snapshot, hash } = actionSnapshot(base());
    expect("undo" in snapshot).toBe(false);
    expect(jcs(snapshot)).not.toContain("undo");
    expect(hash).toBe(HASH_WITHOUT_UNDO);
    const explicit = actionSnapshot(base({ undo: undefined }));
    expect("undo" in explicit.snapshot).toBe(false);
    expect(explicit.hash).toBe(HASH_WITHOUT_UNDO);
  });

  it("an undo's block is kept with exactly its own fields and is bound by the hash", () => {
    const { snapshot, hash } = actionSnapshot(base({ undo: { ...undo(), extra: "x" } as never }));
    expect(snapshot.undo).toEqual({
      undoes_action_id: ORIGINAL_A,
      original_snapshot_hash: "a".repeat(64),
      target_state: { object_id: `${PAGE}@2026-12-10T09:58:00.000Z`, object_status: "active" },
      summary: "Wrong page",
    });
    expect(hash).not.toBe(HASH_WITHOUT_UNDO);
    expect(actionSnapshot(base({ undo: undo() })).hash).toBe(hash);
    // Each part changes the hash: another original, another original hash, another target.
    const others = [
      undo({ undoes_action_id: ORIGINAL_B }),
      undo({ original_snapshot_hash: "b".repeat(64) }),
      undo({ target_state: { object_id: `${PAGE}@2026-12-10T09:59:00.000Z`, object_status: "active" } }), // prettier-ignore
      undo({ target_state: { object_id: `${PAGE}@2026-12-10T09:58:00.000Z`, object_status: null } }), // prettier-ignore
    ].map((u) => actionSnapshot(base({ undo: u })).hash);
    expect(new Set([hash, ...others]).size).toBe(5);
  });

  it("two orgs: each org's snapshot carries its own undo block, and the block is what moves the hash", () => {
    const b = (u?: UndoOfSnapshot) => actionSnapshot(base({ org_id: ORG_B, agent_id: AGENT_B, undo: u })); // prettier-ignore
    const withUndo = b(undo({ undoes_action_id: ORIGINAL_B }));
    expect(withUndo.snapshot.undo?.undoes_action_id).toBe(ORIGINAL_B);
    expect(withUndo.snapshot.org_id).toBe(ORG_B);
    // Same org B input, with and without the block: only the block differs.
    expect(withUndo.hash).not.toBe(b().hash);
    expect(actionSnapshot(base({ undo: undo() })).hash).not.toBe(withUndo.hash);
  });

  it("an extra field inside target_state is dropped; the block sits beside vat, each unchanged", () => {
    const extra = undo({ target_state: { object_id: "p@t", object_status: "active", title: "PRIVATE" } }); // prettier-ignore
    expect(actionSnapshot(base({ undo: extra })).snapshot.undo?.target_state).toEqual({
      object_id: "p@t",
      object_status: "active",
    });
    const vat = {
      supply_kind: "electronic_service",
      supplier_country: "PL",
      customer_country: "DE",
      customer_territory: "mainland",
      single_establishment: true,
      customer_kind: "business",
      customer_vat_id: "DE123456789",
      net_amount: "100000000",
      currency: "EUR",
    } as const;
    const both = actionSnapshot(base({ vat, undo: undo() })).snapshot;
    expect(both.vat).toEqual(actionSnapshot(base({ vat })).snapshot.vat);
    expect(both.undo).toEqual(actionSnapshot(base({ undo: undo() })).snapshot.undo);
  });

  it("a malformed block is refused by field", () => {
    for (const bad of [null, "x", [], 3])
      expect(code(() => actionSnapshot(base({ undo: bad as never })))).toBe("invalid_field:undo");
    expect(code(() => actionSnapshot(base({ undo: undo({ target_state: { object_id: 7, object_status: null } }) })))).toBe(
      "invalid_field:undo.target_state.object_id",
    ); // prettier-ignore
    expect(code(() => actionSnapshot(base({ undo: undo({ undoes_action_id: "x" }) })))).toBe(
      "invalid_field:undo.undoes_action_id",
    );
    expect(code(() => actionSnapshot(base({ undo: undo({ undoes_action_id: ORIGINAL_A.toUpperCase() }) })))).toBe(
      "invalid_field:undo.undoes_action_id",
    ); // prettier-ignore
    expect(code(() => actionSnapshot(base({ undo: undo({ original_snapshot_hash: "A".repeat(64) }) })))).toBe(
      "invalid_field:undo.original_snapshot_hash",
    ); // prettier-ignore
    expect(code(() => actionSnapshot(base({ undo: undo({ target_state: null }) })))).toBe(
      "invalid_field:undo.target_state",
    );
    expect(code(() => actionSnapshot(base({ undo: undo({ target_state: { object_id: "", object_status: null } }) })))).toBe(
      "invalid_field:undo.target_state.object_id",
    ); // prettier-ignore
    expect(code(() => actionSnapshot(base({ undo: undo({ target_state: { object_id: "p", object_status: "" } }) })))).toBe(
      "invalid_field:undo.target_state.object_status",
    ); // prettier-ignore
    expect(code(() => actionSnapshot(base({ undo: undo({ target_state: { object_id: "p", object_status: 3 } }) })))).toBe(
      "invalid_field:undo.target_state.object_status",
    ); // prettier-ignore
  });
  it("A3: the summary is part of the block, normalised, bound by the hash; null is valid; a bad one is refused", () => {
    const h = (summary: unknown) => actionSnapshot(base({ undo: undo({ summary }) }));
    expect(h(null).snapshot.undo?.summary).toBeNull();
    // NFC: the decomposed and the composed form are one summary, one hash.
    expect(h("Cafe\u0301").snapshot.undo?.summary).toBe("Caf\u00e9");
    expect(h("Cafe\u0301").hash).toBe(h("Caf\u00e9").hash);
    expect(new Set([h(null).hash, h("Wrong page").hash, h("Wrong day").hash]).size).toBe(3);
    expect(Array.from(h("x".repeat(500)).snapshot.undo?.summary ?? "")).toHaveLength(500);
    const missing: Record<string, unknown> = { ...undo() };
    delete missing.summary;
    for (const bad of [undefined, "", "x".repeat(501), "two\nlines", "two\r\nlines", 7])
      expect(code(() => h(bad))).toBe("invalid_field:undo.summary");
    expect(code(() => actionSnapshot(base({ undo: missing as never })))).toBe(
      "invalid_field:undo.summary",
    );
  });
});
