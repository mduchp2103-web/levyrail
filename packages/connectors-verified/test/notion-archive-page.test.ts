// ADR-020 §3.2, §6 item 4: `notion.archive_page`, the reverse of `notion.create_page`. Pure, with
// the fake Notion of the forward tests. The judge inverts the forward one's trash check: the page
// must now be in the trash, by an edit at or after the undo's token minute.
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
  type ConnectorRead,
  NOTION_ARCHIVE_PAGE_ERROR_CODES,
  type NotionPageObject,
  judgeNotionArchivedPage as judge,
  judgeNotionPage,
  notionArchivePageAdapter as adapter,
  notionCreatePageAdapter,
  notionUpdatePageAdapter,
} from "../src/index.js";
import { type FakeNotionPage, fakeNotion } from "./support/fake-notion.js";

const never = (): never => {
  throw new Error("expected a value");
};

const PAGE = "59833787-2cf9-4fdf-8782-e53db20768a5";
const OTHER = "00000000-0000-4000-8000-000000000000";
const ACCT = "11111111-1111-4111-8111-111111111111";
const ok = { page_id: PAGE };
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

describe("notion.archive_page is a reverse type (ADR-020 §3.1, amendment A1)", () => {
  it("is undo-only: the registry says so for it, and not for its forward type", () => {
    expect(adapter.undo_only).toBe(true);
    const reg = createRegistry([notionCreatePageAdapter, adapter]);
    expect(reg.undoOnly("notion.archive_page")).toBe(true);
    expect(reg.undoOnly("notion.create_page")).toBe(false);
    // The marker does not hide it: the worker and the undo path still resolve it.
    expect(reg.resolve("notion.archive_page", "delegated")).toBe(adapter);
  });
});

describe("notion.archive_page prepare", () => {
  it("accepts the page id and an optional account, and names schema, target and host", () => {
    expect(prepare(ok)).toEqual({
      payload_schema: "levyrail.notion_archive_page.v1",
      payload: ok,
      target: { host: "api.notion.com", url: `https://api.notion.com/v1/pages/${PAGE}` },
    });
    expect(prepare({ ...ok, account: ACCT }).payload).toEqual({ page_id: PAGE, account: ACCT });
  });

  it("refuses with a code of the closed list, at the path", () => {
    expect(refused({ ...ok, extra: 1 })).toBe("unknown_field $.extra");
    expect(refused({ ...ok, properties: {} })).toBe("unknown_field $.properties");
    expect(refused({})).toBe("missing_field $.page_id");
    expect(refused({ account: ACCT })).toBe("missing_field $.page_id");
    for (const bad of ["acct_1", "ABCDEF01-1111-4111-8111-111111111111", 5, ""])
      expect(refused({ ...ok, account: bad }), String(bad)).toBe("invalid_account $.account");
  });

  it("the page id is a lower-case UUID: no path, no URL, no number", () => {
    for (const bad of [
      PAGE.toUpperCase(),
      PAGE.replaceAll("-", ""),
      `${PAGE}/children`,
      `https://www.notion.so/${PAGE}`,
      "../x",
      "",
      7,
      null,
    ])
      expect(refused({ page_id: bad }), String(bad)).toBe("invalid_page $.page_id");
  });

  it("its closed list is the forward type's codes for the same fields", () => {
    expect([...NOTION_ARCHIVE_PAGE_ERROR_CODES].sort()).toEqual(
      ["invalid_account", "invalid_page", "missing_field", "unknown_field"].sort(),
    );
  });

  it("the estimate is a declared 0: nothing is spent", () => {
    const known = (amount_micros: string) =>
      ({ state: "known", amount_micros, currency: "USD", basis: "customer_estimate" }) as const;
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
    action_type: "notion.archive_page",
    execution_mode: "delegated",
    org_id: "org-a",
    agent_id: "agent-a",
    payload_schema: p.payload_schema,
    payload: p.payload,
    target: p.target,
    estimate: { state: "known", amount_micros: "0", currency: "USD", basis: "customer_estimate" },
    expires_at: "2026-12-20T00:00:00Z",
  }).snapshot;
};

describe("notion.archive_page plan and registry", () => {
  it("the plan reads the payload's page and names no property", () => {
    expect(adapter.verification_plan(snap())).toEqual([
      {
        check: "connector_read",
        params: { provider: "notion", page: { id: PAGE }, properties: {} },
      },
    ]);
    expect(adapter.verification_plan(snap({ ...ok, account: ACCT }))[0]?.params).toEqual({
      provider: "notion",
      page: { id: PAGE },
      properties: {},
    });
    expect(adapter.verification_plan({ ...snap(), payload_schema: "levyrail.custom.v1" })).toEqual(
      [],
    );
    expect(adapter.verification_plan({ ...snap(), payload: { page_id: "not-a-uuid" } })).toEqual(
      [],
    );
  });

  it("is a delegated-only adapter of its own type, beside the forward one", () => {
    const reg = createRegistry([notionUpdatePageAdapter, adapter]);
    expect(reg.resolve("notion.archive_page", "delegated")).toBe(adapter);
    expect(reg.resolve("notion.archive_page", "managed")).toEqual({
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

const T0 = "2026-12-18T10:00:40.000Z"; // the undo's token was issued in the minute 10:00
const TRASHED: FakeNotionPage = {
  id: PAGE,
  last_edited_time: "2026-12-18T10:01:00.000Z",
  archived: true,
  properties: { Secret: { kind: "string", value: "customer content that is not named" } },
};

const plan = () => (adapter.verification_plan(snap())[0] ?? never()).params;
const req = () => ({
  provider: "notion" as const,
  operation: "page" as const,
  params: plan() as never,
  action_id: "u1",
});
const read = async (f: ReturnType<typeof fakeNotion>, issued = T0) =>
  judge(plan(), await f.port({ token_issued_at: issued, reported_object_id: null })(req()));
/** A port answer changed after the fact: what a broken or lying port could hand the judge. */
const patched = async (patch: Partial<NotionPageObject> | ((o: NotionPageObject) => unknown)) => {
  const r = await fakeNotion([TRASHED]).port({ token_issued_at: T0, reported_object_id: null })(
    req(),
  );
  if (r.result !== "ok") return never();
  const objects = r.objects.map((o) =>
    typeof patch === "function" ? patch(o) : { ...o, ...patch },
  ) as NotionPageObject[];
  return { ...r, objects } satisfies ConnectorRead<NotionPageObject>;
};

describe("what a read proves (ADR-020 §3.2)", () => {
  it("passes when the payload's page is in the trash by an edit after the token", async () => {
    const f = fakeNotion([TRASHED]);
    const r = await read(f);
    expect(r.result).toBe("pass");
    expect(r.evidence).toEqual({
      provider: "notion",
      verdict: "pass",
      // the provider's own object: the database keys an undo's evidence as `<object_id>#undo`
      object_id: `${PAGE}@2026-12-18T10:01:00.000Z`,
      object_status: "archived",
      last_edited_time: "2026-12-18T10:01:00.000Z",
      failed: null,
      error: null,
    });
    // one GET of the payload's page, naming no property
    expect(f.calls).toEqual([
      { method: "GET", host: "api.notion.com", path: `/v1/pages/${PAGE}`, names: [] },
    ]);
    expect(JSON.stringify(r.evidence)).not.toContain("customer content");
    expect(JSON.stringify(r.evidence)).not.toContain("Secret");
  });

  // In the trash with `archived: false` passes too: the port's page read folds Notion's `in_trash`
  // into `archived` (apps/worker/src/verify/connector-read.ts), so the judge sees `archived: true`.
  // That fold is the port's (C1), tested with the worker wiring of this type.
  it("a page neither archived nor in the trash is a mismatch on status", async () => {
    const r = await read(fakeNotion([{ ...TRASHED, archived: false }]));
    expect(r.result).toBe("fail");
    expect(r.evidence).toMatchObject({
      verdict: "mismatch",
      failed: "status",
      object_status: "active",
      error: null,
    });
  });

  it("the time is by the minute: the token's own minute passes, an earlier one is a mismatch", async () => {
    const same = await read(
      fakeNotion([{ ...TRASHED, last_edited_time: "2026-12-18T10:00:00.000Z" }]),
    );
    expect(same.result).toBe("pass");
    const earlier = await read(
      fakeNotion([{ ...TRASHED, last_edited_time: "2026-12-18T09:59:00.000Z" }]),
    );
    expect(earlier.result).toBe("fail");
    expect(earlier.evidence).toMatchObject({
      verdict: "mismatch",
      failed: "object_older_than_token",
    });
    // already in the trash long before the undo: proves nothing about this undo
    const old = await read(
      fakeNotion([{ ...TRASHED, last_edited_time: "2026-12-01T08:00:00.000Z" }]),
    );
    expect(old.evidence).toMatchObject({ verdict: "mismatch", failed: "object_older_than_token" });
    const edge = await read(
      fakeNotion([{ ...TRASHED, last_edited_time: "2026-12-18T10:00:59.999Z" }]),
      "2026-12-18T10:01:05.000Z",
    );
    expect(edge.evidence).toMatchObject({ failed: "object_older_than_token" });
  });

  it("another page id in the answer is a mismatch, even if the port answers it", async () => {
    const r = judge(plan(), await patched({ id: OTHER }));
    expect(r.result).toBe("fail");
    expect(r.evidence).toMatchObject({
      verdict: "mismatch",
      failed: "wrong_parent",
      object_id: `${OTHER}@2026-12-18T10:01:00.000Z`,
    });
  });

  it("status is judged before time: a live page edited before the token is status", async () => {
    const r = await read(
      fakeNotion([{ ...TRASHED, archived: false, last_edited_time: "2026-12-01T08:00:00.000Z" }]),
    );
    expect(r.evidence).toMatchObject({ failed: "status" });
  });

  it("no answer is unknown, never a fail: no credential, provider down, a cut answer, no page", async () => {
    for (const [mode, error] of [
      ["no_credential", "no_credential"],
      ["unavailable", "provider_unavailable"],
      ["truncated", "read_truncated"],
    ] as const) {
      const f = fakeNotion([TRASHED]);
      f.state.mode = mode;
      const r = await read(f);
      expect(r.result, mode).toBe("unknown");
      expect(r.evidence, mode).toMatchObject({ verdict: "unknown", error, object_id: null });
    }
    const none = await read(fakeNotion([]));
    expect(none.result).toBe("unknown");
    expect(none.evidence).toMatchObject({ verdict: "unknown", error: "page_not_found" });
  });

  it("a malformed answer is unknown, never a verdict: two pages, a bad time, a bad id or state", async () => {
    const r1 = await fakeNotion([TRASHED]).port({ token_issued_at: T0, reported_object_id: null })(
      req(),
    );
    if (r1.result !== "ok") return never();
    expect(
      judge(plan(), { ...r1, objects: [...r1.objects, ...r1.objects] }).evidence,
    ).toMatchObject({ verdict: "unknown", error: "ambiguous" });
    for (const [patch, why] of [
      [{ last_edited_time: "2027" }, "time not RFC 3339"],
      [{ last_edited_time: 2027 as never }, "time a number"],
      [{ archived: "true" as never }, "archived not a boolean"],
      [{ id: 5 as never }, "id not a string"],
    ] as const) {
      const r = judge(plan(), await patched(patch));
      expect(r.result, why).toBe("unknown");
      expect(r.evidence, why).toMatchObject({
        verdict: "unknown",
        error: "malformed",
        object_id: null,
      });
    }
  });

  it("an unreadable token time is unknown invalid_plan (#1053)", async () => {
    for (const bad of ["not a time", 2026, [T0], "2026"]) {
      const r = await read(fakeNotion([TRASHED]), bad as never);
      expect(r.result, JSON.stringify(bad)).toBe("unknown");
      expect(r.evidence).toMatchObject({ verdict: "unknown", error: "invalid_plan" });
    }
  });

  it("a plan that is not this type's concludes nothing", async () => {
    const answer = await patched({});
    for (const bad of [
      { provider: "stripe" },
      null,
      { provider: "notion", page: { id: "x" }, properties: {} },
      // a plan naming properties is the forward type's, not this one's
      { provider: "notion", page: { id: PAGE }, properties: { S: { kind: "string", value: "x" } } },
    ]) {
      const r = judge(bad, answer);
      expect(r.result, JSON.stringify(bad)).toBe("unknown");
      expect(r.evidence).toMatchObject({ error: "invalid_plan" });
    }
  });
});

describe("the plan is told apart from notion.update_page's by its empty properties", () => {
  it("each judge refuses the other type's plan as invalid_plan, never a verdict", async () => {
    const answer = await patched({});
    const archivePlan = plan();
    expect(judgeNotionPage(archivePlan, answer).evidence).toMatchObject({
      verdict: "unknown",
      error: "invalid_plan",
    });
    const updatePlan = (
      notionUpdatePageAdapter.verification_plan(
        actionSnapshot({
          action_type: "notion.update_page",
          execution_mode: "delegated",
          org_id: "org-a",
          agent_id: "agent-a",
          ...(() => {
            const p = notionUpdatePageAdapter.prepare(
              canonicalPayload({ page_id: PAGE, properties: { S: "x" } }),
            );
            return { payload_schema: p.payload_schema, payload: p.payload, target: p.target };
          })(),
          estimate: {
            state: "known",
            amount_micros: "0",
            currency: "USD",
            basis: "customer_estimate",
          },
          expires_at: "2026-12-20T00:00:00Z",
        }).snapshot,
      )[0] ?? never()
    ).params;
    expect(judge(updatePlan, answer).evidence).toMatchObject({
      verdict: "unknown",
      error: "invalid_plan",
    });
  });
});

describe("observe_result (leaving UNKNOWN)", () => {
  const ctx = (ports: Record<string, unknown>) => ({
    org_id: "org-a",
    action_id: "u1",
    snapshot: snap(),
    credential_ref: null,
    ports,
  });
  const observe = async (c: Parameters<NonNullable<typeof adapter.observe_result>>[0]) =>
    (await adapter.observe_result?.(c)) ?? never();
  const port = (f: ReturnType<typeof fakeNotion>) => ({
    [CONNECTOR_READ_PORT]: f.port({ token_issued_at: T0, reported_object_id: null }),
  });

  it("present on a pass, not_seen on a mismatch, inconclusive without a port or an answer", async () => {
    expect(await observe(ctx(port(fakeNotion([TRASHED]))))).toMatchObject({
      kind: "present",
      external_action_id: `${PAGE}@2026-12-18T10:01:00.000Z`,
    });
    const live = fakeNotion([{ ...TRASHED, archived: false }]);
    expect((await observe(ctx(port(live)))).kind).toBe("not_seen");
    expect(await observe(ctx({}))).toEqual({ kind: "inconclusive", code: "no_port" });
    const other = {
      ...ctx(port(fakeNotion([TRASHED]))),
      snapshot: { ...snap(), payload_schema: "levyrail.custom.v1" },
    };
    expect(await observe(other)).toEqual({ kind: "inconclusive", code: "no_plan" });
    const down = fakeNotion([TRASHED]);
    down.state.mode = "unavailable";
    expect(await observe(ctx(port(down)))).toEqual({
      kind: "inconclusive",
      code: "provider_unavailable",
    });
    expect(await observe(ctx(port(fakeNotion([]))))).toEqual({
      kind: "inconclusive",
      code: "page_not_found",
    });
  });
});
