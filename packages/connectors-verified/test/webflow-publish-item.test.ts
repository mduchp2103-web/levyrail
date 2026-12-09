// docs/debut/f1b-google-webflow-connectors-spec.md §2, §3.1, §6: `webflow.publish_item`. Pure, like
// `notion.update_page`: the item is the payload's, live, published after the token, and every named
// field holds the proposed value. A 404 or a never-published item is `unknown`, never a fail.
import {
  AdapterPayloadError,
  SnapshotError,
  actionSnapshot,
  canonicalPayload,
  createRegistry,
} from "@levyrail/actions-core";
import { describe, expect, it } from "vitest";
import {
  CONNECTOR_READ_PORT,
  WEBFLOW_PUBLISH_ITEM_ERROR_CODES,
  judgeWebflowItem,
  notionUpdatePageAdapter,
  webflowPublishItemAdapter as adapter,
} from "../src/index.js";
import { type FakeWebflowItem, fakeWebflow } from "./support/fake-webflow.js";

const never = (): never => {
  throw new Error("expected a value");
};
const omit = (o: Record<string, unknown>, ...keys: string[]) =>
  Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));

const COLLECTION = "6512a3f4b5c6d7e8f9a0b1c2";
const ITEM = "6512a3f4b5c6d7e8f9a0b1d3";
const ok = {
  collection_id: COLLECTION,
  item_id: ITEM,
  fields: { name: "Spring sale", "price-eur": 49, featured: true },
};
const prepare = (payload: unknown) => adapter.prepare(canonicalPayload(payload));
const refused = (payload: unknown): string => {
  try {
    prepare(payload);
  } catch (e) {
    if (e instanceof AdapterPayloadError) return `${e.code} ${e.path}`;
    throw e;
  }
  throw new Error("expected a refusal, but the payload was accepted");
};

describe("webflow.publish_item prepare", () => {
  it("accepts the payload and names schema, the live item's URL and host (api.webflow.com)", () => {
    expect(prepare(ok)).toEqual({
      payload_schema: "levyrail.webflow_publish_item.v1",
      payload: ok,
      target: {
        host: "api.webflow.com",
        url: `https://api.webflow.com/v2/collections/${COLLECTION}/items/${ITEM}/live`,
      },
    });
    const acct = "11111111-1111-4111-8111-111111111111";
    expect(prepare({ ...ok, account: acct }).payload).toMatchObject({ account: acct });
  });

  it("refuses with a code of the closed list, at the path", () => {
    expect(refused({ ...ok, site_id: COLLECTION })).toBe("unknown_field $.site_id");
    expect(refused(omit(ok, "collection_id"))).toBe("missing_field $.collection_id");
    expect(refused(omit(ok, "item_id"))).toBe("missing_field $.item_id");
    expect(refused(omit(ok, "fields"))).toBe("missing_field $.fields");
    expect(refused({ ...ok, account: "acct_1" })).toBe("invalid_account $.account");
  });

  it("ids are 24 lower-case hex characters: no path, no URL, no upper case, no number", () => {
    for (const bad of [
      COLLECTION.toUpperCase(),
      `${COLLECTION}0`,
      COLLECTION.slice(1),
      `${COLLECTION.slice(0, 20)}/../`,
      `https://api.webflow.com/v2/collections/${COLLECTION}`,
      "",
      7,
    ]) {
      expect(refused({ ...ok, collection_id: bad }), String(bad)).toBe(
        "invalid_collection_id $.collection_id",
      );
      expect(refused({ ...ok, item_id: bad }), String(bad)).toBe("invalid_item_id $.item_id");
    }
  });

  it("fields: 1 to 50 keys, each a string, a safe integer or a boolean, by Notion's rules", () => {
    const many = (n: number) =>
      Object.fromEntries(Array.from({ length: n }, (_, i) => [`f${i}`, i]));
    expect(prepare({ ...ok, fields: many(50) })).toBeDefined();
    expect(refused({ ...ok, fields: many(51) })).toBe("invalid_fields $.fields");
    expect(refused({ ...ok, fields: {} })).toBe("invalid_fields $.fields");
    for (const bad of [[], "name", null, 5, true])
      expect(refused({ ...ok, fields: bad }), String(bad)).toBe("invalid_fields $.fields");
    for (const bad of [null, [], {}, "x".repeat(2001), "a\u0000b"])
      expect(refused({ ...ok, fields: { name: bad } }), JSON.stringify(bad)).toBe(
        "invalid_fields $.fields.name",
      );
    expect(refused({ ...ok, fields: { "a\nb": "x" } })).toBe("invalid_fields $.fields.a\nb");
    expect(refused({ ...ok, fields: { ["n".repeat(101)]: "x" } })).toBe(
      `invalid_fields $.fields.${"n".repeat(101)}`,
    );
    expect(prepare({ ...ok, fields: { body: "line\nbreak\tand tab", empty: "" } })).toBeDefined();
  });

  it("every code it can raise is in the published closed list", () => {
    expect([...WEBFLOW_PUBLISH_ITEM_ERROR_CODES].sort()).toEqual(
      [
        "invalid_account",
        "invalid_collection_id",
        "invalid_fields",
        "invalid_item_id",
        "missing_field",
        "unknown_field",
      ].sort(),
    );
  });
});

describe("webflow.publish_item estimate (F1 §2a)", () => {
  const known = (amount_micros: string) =>
    ({ state: "known", amount_micros, currency: "USD", basis: "customer_estimate" }) as const;
  it("is the agent's declared cost of the call and must be 0: nothing is spent", () => {
    expect(adapter.estimate(prepare(ok), known("0"))).toEqual(known("0"));
    for (const [declared, code] of [
      [known("1"), "invalid_estimate"],
      [null, "estimate_required"],
    ] as const) {
      try {
        adapter.estimate(prepare(ok), declared);
        throw new Error(`expected ${code}`);
      } catch (e) {
        expect((e as SnapshotError).code).toBe(code);
      }
    }
  });
});

const snap = (payload: unknown = ok) => {
  const p = prepare(payload);
  return actionSnapshot({
    action_type: "webflow.publish_item",
    execution_mode: "delegated",
    org_id: "org-a",
    agent_id: "agent-a",
    payload_schema: p.payload_schema,
    payload: p.payload,
    target: p.target,
    estimate: { state: "known", amount_micros: "0", currency: "USD", basis: "customer_estimate" },
    expires_at: "2026-12-10T00:00:00Z",
  }).snapshot;
};

describe("webflow.publish_item verification plan and registry", () => {
  it("the plan names the collection, the item and the expected kind and string of each field", () => {
    expect(adapter.verification_plan(snap())).toEqual([
      {
        check: "connector_read",
        params: {
          provider: "webflow",
          collection: { id: COLLECTION },
          item: { id: ITEM },
          fields: {
            featured: { kind: "boolean", value: "true" },
            name: { kind: "string", value: "Spring sale" },
            "price-eur": { kind: "number", value: "49" },
          },
        },
      },
    ]);
    expect(adapter.verification_plan({ ...snap(), payload_schema: "levyrail.custom.v1" })).toEqual(
      [],
    );
  });

  it("registers as a delegated-only adapter next to the others", () => {
    const reg = createRegistry([notionUpdatePageAdapter, adapter]);
    expect(reg.resolve("webflow.publish_item", "delegated")).toBe(adapter);
    expect(reg.resolve("webflow.publish_item", "managed")).toEqual({
      refused: "execution_mode_not_allowed",
    });
    expect(adapter.capabilities).toEqual({
      execute: false,
      observe: true,
      verify: true,
      report_cost: false,
    });
  });
});

const T0 = "2026-12-09T10:00:40.250Z"; // the token was issued
const LIVE: FakeWebflowItem = {
  collection_id: COLLECTION,
  id: ITEM,
  last_published: "2026-12-09T10:01:05.123Z",
  fields: {
    name: { kind: "string", value: "Spring sale" },
    "price-eur": { kind: "number", value: "49" },
    featured: { kind: "boolean", value: "true" },
    "post-body": { kind: "string", value: "customer content that is not named" },
  },
};

describe("what a live read proves (F1b §3.1)", () => {
  const plan = () => (adapter.verification_plan(snap())[0] ?? never()).params;
  const req = () => ({
    provider: "webflow" as const,
    operation: "live_item" as const,
    params: plan() as never,
    action_id: "a1",
  });
  const read = async (f: ReturnType<typeof fakeWebflow>, issued = T0) =>
    judgeWebflowItem(
      plan(),
      await f.port({ token_issued_at: issued, reported_object_id: null })(req()),
    );
  const item = (over: Partial<FakeWebflowItem>) => fakeWebflow([{ ...LIVE, ...over }]);

  it("passes when the live item holds every named value and was published after the token", async () => {
    const f = fakeWebflow([LIVE]);
    const r = await read(f);
    expect(r.result).toBe("pass");
    expect(r.evidence).toEqual({
      provider: "webflow",
      verdict: "pass",
      // one publish of one item verifies one action: the evidence key carries the publish time
      object_id: `${ITEM}@2026-12-09T10:01:05.123Z`,
      object_status: "live",
      last_edited_time: "2026-12-09T10:01:05.123Z",
      properties_checked: "3",
      failed: null,
      error: null,
    });
    // one GET of the payload's live item, asking for exactly the named fields
    expect(f.calls.map((c) => ({ ...c, names: [...c.names].sort() }))).toEqual([
      {
        method: "GET",
        host: "api.webflow.com",
        path: `/v2/collections/${COLLECTION}/items/${ITEM}/live`,
        names: ["featured", "name", "price-eur"],
      },
    ]);
  });

  it("no evidence holds a field name or value", async () => {
    const r = await read(fakeWebflow([LIVE]));
    const text = JSON.stringify(r.evidence);
    for (const secret of ["Spring sale", "price-eur", "featured", "customer content"])
      expect(text).not.toContain(secret);
  });

  it("a publish in the same millisecond as the token passes; one later passes", async () => {
    expect((await read(item({ last_published: T0 }))).result).toBe("pass");
    expect((await read(item({ last_published: "2026-12-10T00:00:00.000Z" }))).result).toBe("pass");
  });

  it("a publish before the token is a mismatch; one earlier in the token's own second is unknown (skew)", async () => {
    const older = await read(item({ last_published: "2026-12-09T10:00:39.999Z" }));
    expect(older.result).toBe("fail");
    expect(older.evidence).toMatchObject({
      verdict: "mismatch",
      failed: "object_older_than_token",
      error: null,
    });
    const skew = await read(item({ last_published: "2026-12-09T10:00:40.100Z" }));
    expect(skew.result).toBe("unknown");
    expect(skew.evidence).toMatchObject({ error: "same_second_as_token", failed: null });
  });

  it("a draft or an archived item is a mismatch on status, never a pass", async () => {
    for (const [over, status] of [
      [{ is_draft: true }, "draft"],
      [{ is_archived: true }, "archived"],
      [{ is_archived: true, is_draft: true }, "archived"],
    ] as const) {
      const r = await read(item(over));
      expect(r.result).toBe("fail");
      expect(r.evidence).toMatchObject({ failed: "status", object_status: status });
    }
  });

  it("a named field that is absent, of another kind or of another value is a mismatch", async () => {
    for (const fields of [
      { ...LIVE.fields, name: { kind: "string", value: "Winter sale" } },
      { ...LIVE.fields, "price-eur": { kind: "string", value: "49" } },
      { ...LIVE.fields, featured: { kind: "boolean", value: "false" } },
      omit(LIVE.fields, "name"),
    ] as FakeWebflowItem["fields"][]) {
      const r = await read(item({ fields }));
      expect(r.result).toBe("fail");
      expect(r.evidence).toMatchObject({ failed: "properties", properties_checked: "3" });
    }
  });

  it("values that held already plus an old publish prove nothing", async () => {
    const r = await read(item({ last_published: "2026-12-01T00:00:00.000Z" }));
    expect(r.evidence).toMatchObject({ failed: "object_older_than_token" });
  });

  it("an answer naming another item is wrong_parent", async () => {
    const r = await read(item({ answer_id: "6512a3f4b5c6d7e8f9a0b1ff" }));
    expect(r.result).toBe("fail");
    expect(r.evidence).toMatchObject({ failed: "wrong_parent" });
  });

  it("an item of another collection is a 404: unknown item_not_found, never a fail", async () => {
    const f = item({ collection_id: "6512a3f4b5c6d7e8f9a0b1ee" });
    const r = await read(f);
    expect(r.result).toBe("unknown");
    expect(r.evidence).toMatchObject({ error: "item_not_found", object_id: null });
    expect(f.calls).toHaveLength(1); // the read was of the payload's collection only
    expect((await read(fakeWebflow([]))).evidence).toMatchObject({ error: "item_not_found" });
  });

  it("a never-published item is unknown not_published, with no object id", async () => {
    const r = await read(item({ last_published: null }));
    expect(r.result).toBe("unknown");
    expect(r.evidence).toMatchObject({ error: "not_published", object_id: null, failed: null });
  });

  it("an unreadable stamp is unknown read_failed, never a pass", async () => {
    const r = await read(item({ last_published: "yesterday" }));
    expect(r.result).toBe("unknown");
    expect(r.evidence).toMatchObject({ error: "read_failed" });
  });

  it("the key and the time are one canonical spelling of the publish (C4 review of #957)", async () => {
    const a = await read(item({ last_published: "2026-12-09T10:01:05.123Z" }));
    const b = await read(item({ last_published: "2026-12-09T11:01:05.123+01:00" }));
    expect(a.evidence.object_id).toBe(`${ITEM}@2026-12-09T10:01:05.123Z`);
    expect(b.evidence.object_id).toBe(a.evidence.object_id);
    expect(b.evidence.last_edited_time).toBe("2026-12-09T10:01:05.123Z");
  });

  it("an unreadable token time is unknown, never a pass; an unreadable stamp names no object", async () => {
    const r = await read(fakeWebflow([LIVE]), "not a time");
    expect(r.result).toBe("unknown");
    expect(r.evidence).toMatchObject({ error: "invalid_plan" });
    const bad = await read(item({ last_published: "yesterday", is_draft: true }));
    expect(bad.result).toBe("unknown");
    expect(bad.evidence).toMatchObject({ error: "read_failed", object_id: null, failed: null });
  });

  it("no answer is unknown with the port's reason, never a fail", async () => {
    for (const [mode, error] of [
      ["no_credential", "no_credential"],
      ["unavailable", "provider_unavailable"],
      ["truncated", "read_truncated"],
      ["two", "ambiguous"],
    ] as const) {
      const f = fakeWebflow([LIVE]);
      f.state.mode = mode;
      const r = await read(f);
      expect(r.result, mode).toBe("unknown");
      expect(r.evidence.error, mode).toBe(error);
    }
  });

  it("a plan that is not Webflow's is unknown invalid_plan and reads nothing", async () => {
    const f = fakeWebflow([LIVE]);
    const port = f.port({ token_issued_at: T0, reported_object_id: null });
    const good = plan() as Record<string, unknown>;
    for (const bad of [null, {}, { ...good, provider: "notion" }, { ...good, fields: {} }])
      expect(judgeWebflowItem(bad, await port(req())).evidence.error).toBe("invalid_plan");
  });
});

describe("observe_result (ADR-007 §2.4)", () => {
  const ctx = (port: unknown) =>
    ({ snapshot: snap(), action_id: "a1", ports: { [CONNECTOR_READ_PORT]: port } }) as never;
  it("present with the evidence and the object id on a pass", async () => {
    const f = fakeWebflow([LIVE]);
    const r = await adapter.observe_result?.(
      ctx(f.port({ token_issued_at: T0, reported_object_id: null })),
    );
    expect(r).toMatchObject({
      kind: "present",
      external_action_id: `${ITEM}@2026-12-09T10:01:05.123Z`,
    });
  });
  it("inconclusive when the item is not live, or there is no port; not_seen on a mismatch", async () => {
    const none = fakeWebflow([]);
    expect(
      await adapter.observe_result?.(
        ctx(none.port({ token_issued_at: T0, reported_object_id: null })),
      ),
    ).toEqual({ kind: "inconclusive", code: "item_not_found" });
    expect(await adapter.observe_result?.(ctx(undefined))).toEqual({
      kind: "inconclusive",
      code: "no_port",
    });
    const draft = fakeWebflow([{ ...LIVE, is_draft: true }]);
    expect(
      await adapter.observe_result?.(
        ctx(draft.port({ token_issued_at: T0, reported_object_id: null })),
      ),
    ).toMatchObject({ kind: "not_seen" });
  });
});
