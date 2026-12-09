// docs/debut/f1c-notion-shopify-content-spec.md (Draft) §1, §4, §8: `notion.create_page`. Pure, over a
// fake Notion; the adapter is in no registry until the founder's D-c1 to D-c3 and C1's port.
// §8.5 (an object verified for org A is not reused for org B) is the worker's evidence key, not
// this package's: it is tested where the key is written.
import { AdapterPayloadError, actionSnapshot, canonicalPayload } from "@levyrail/actions-core";
import { describe, expect, it } from "vitest";
import {
  CONNECTOR_READ_PORT,
  NOTION_CREATE_PAGE_ERROR_CODES,
  judgeNotionCreatedPage,
  notionCreatePageAdapter as adapter,
} from "../src/index.js";
import { type FakeCreatedPage, fakeNotionCreated } from "./support/fake-notion-created.js";

const never = (): never => {
  throw new Error("expected a value");
};
const omit = (o: Record<string, unknown>, ...keys: string[]) =>
  Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));

const PARENT = "59833787-2cf9-4fdf-8782-e53db20768a5";
const DB = "6a944898-3d0a-4e0e-9893-f64ec31879b6";
const NEW = "1f2e3d4c-5b6a-4978-8695-a4b3c2d1e0f9";
const T0 = "2026-12-05T10:00:30.000Z"; // the token, mid-minute
const ok = {
  parent: { page_id: PARENT },
  title: "Brief: Q1 launch",
  properties: { Status: "Draft" },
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
const snap = (payload: unknown = ok) => {
  const p = prepare(payload);
  return actionSnapshot({
    action_type: "notion.create_page",
    execution_mode: "delegated",
    org_id: "org-a",
    agent_id: "agent-a",
    payload_schema: p.payload_schema,
    payload: p.payload,
    target: p.target,
    estimate: { state: "known", amount_micros: "0", currency: "USD", basis: "customer_estimate" },
    expires_at: "2026-12-06T00:00:00Z",
  }).snapshot;
};
const plan = (payload: unknown = ok) =>
  (adapter.verification_plan(snap(payload))[0] ?? never()).params;

const PAGE: FakeCreatedPage = {
  id: NEW,
  parent: { kind: "page", id: PARENT },
  created_time: "2026-12-05T10:00:00.000Z", // the token's minute: inside the stated window
  title: "Brief: Q1 launch",
  properties: { Status: { kind: "string", value: "Draft" } },
};
const judge = async (
  page: FakeCreatedPage | null,
  opts: {
    reported?: string | null;
    mode?: "ok" | "unavailable" | "truncated" | "twice";
    payload?: unknown;
  } = {},
) => {
  const f = fakeNotionCreated(page === null ? [] : [page]);
  f.state.mode = opts.mode ?? "ok";
  const params = plan(opts.payload ?? ok) as never;
  const read = await f.port({
    token_issued_at: T0,
    reported_object_id: opts.reported === undefined ? NEW : opts.reported,
  })({ provider: "notion", operation: "created_page", params, action_id: "a1" });
  return { j: judgeNotionCreatedPage(params, read), calls: f.calls };
};

describe("notion.create_page prepare", () => {
  it("accepts a page or a database parent, names schema, target and host", () => {
    expect(prepare(ok)).toEqual({
      payload_schema: "levyrail.notion_create_page.v1",
      payload: ok,
      target: { host: "api.notion.com", url: "https://api.notion.com/v1/pages" },
    });
    expect(prepare({ parent: { database_id: DB }, title: "x" }).payload).toEqual({
      parent: { database_id: DB },
      title: "x",
    });
  });
  it("refuses with a code of the closed list, at the path", () => {
    expect(refused({ ...ok, body: "text" })).toBe("unknown_field $.body");
    expect(refused(omit(ok, "parent"))).toBe("missing_field $.parent");
    expect(refused(omit(ok, "title"))).toBe("missing_field $.title");
    expect(refused({ ...ok, account: "acct" })).toBe("invalid_account $.account");
    for (const parent of [
      PARENT,
      {},
      { page_id: PARENT, database_id: DB },
      { page_id: PARENT.toUpperCase() },
      { workspace: true },
    ])
      expect(refused({ ...ok, parent })).toBe("invalid_parent $.parent");
    for (const title of ["", 3, "a\tb", "a\u0000", "x".repeat(2001)])
      expect(refused({ ...ok, title })).toBe("invalid_title $.title");
    expect(prepare({ ...ok, title: "line 1\nline 2" }).payload).toMatchObject({
      title: "line 1\nline 2",
    });
    for (const properties of [{}, [], { "": "x" }, { A: null }, { A: { b: 1 } }])
      expect(refused({ ...ok, properties }).startsWith("invalid_properties")).toBe(true);
    expect(NOTION_CREATE_PAGE_ERROR_CODES).toContain("invalid_title");
  });
  it("declares nothing spent (F1 §2a): only a known 0 estimate", () => {
    expect(adapter.modes).toEqual(["delegated"]);
    expect(adapter.capabilities.execute).toBe(false);
  });
});

describe("notion.create_page verification", () => {
  it("the plan names the parent, the title and the properties as kinds and strings", () => {
    expect(plan()).toEqual({
      provider: "notion",
      parent: { kind: "page", id: PARENT },
      title: "Brief: Q1 launch",
      properties: { Status: { kind: "string", value: "Draft" } },
    });
  });

  it("passes: the reported page, under the parent, with the title, made in the token's minute", async () => {
    const { j, calls } = await judge(PAGE);
    expect(j.result).toBe("pass");
    expect(j.evidence).toMatchObject({
      object_id: `${NEW}@2026-12-05T10:00:00.000Z`,
      object_status: "active",
      created_at: "2026-12-05T10:00:00.000Z",
      properties_checked: "2",
      failed: null,
      error: null,
    });
    // GET of the reported page only: no write method, no other path (F1c §8.2)
    expect(calls).toEqual([{ method: "GET", host: "api.notion.com", path: `/v1/pages/${NEW}` }]);
  });

  it("an undashed or upper-case reported id is the same page", async () => {
    for (const reported of [NEW.replace(/-/g, ""), NEW.toUpperCase()])
      expect((await judge(PAGE, { reported })).j.result).toBe("pass");
  });

  it("a database parent with a title property named Name passes (the port reads it by type)", async () => {
    const payload = { parent: { database_id: DB }, title: "Row" };
    const page = { ...PAGE, parent: { kind: "database" as const, id: DB }, title: "Row" };
    expect((await judge(page, { payload })).j.result).toBe("pass");
  });

  it("a database page whose title property (named Name) differs fails as title", async () => {
    const payload = { parent: { database_id: DB }, title: "Row" };
    const page = { ...PAGE, parent: { kind: "database" as const, id: DB }, title: "Row 2" };
    expect((await judge(page, { payload })).j.evidence).toMatchObject({ failed: "title" });
  });

  it("each failing check is a mismatch with its code, never a pass", async () => {
    const cases: [Partial<FakeCreatedPage>, string][] = [
      [{ parent: { kind: "page", id: DB } }, "wrong_parent"],
      [{ parent: { kind: "database", id: PARENT } }, "wrong_parent"],
      [{ archived: true }, "status"],
      [{ in_trash: true }, "status"],
      [{ title: "Brief: Q1 launch " }, "title"],
      [{ properties: { Status: { kind: "string", value: "Done" } } }, "properties"],
      [{ properties: {} }, "properties"],
      [{ created_time: "2026-12-05T09:59:00.000Z" }, "object_older_than_token"],
    ];
    for (const [over, failed] of cases) {
      const { j } = await judge({ ...PAGE, ...over });
      expect(j.result).toBe("fail");
      expect(j.evidence).toMatchObject({ verdict: "mismatch", failed, error: null });
    }
  });

  it("no answer is unknown, never a fail", async () => {
    const cases: [FakeCreatedPage | null, Parameters<typeof judge>[1], string][] = [
      [PAGE, { reported: null }, "reported_missing"],
      [PAGE, { reported: "not-an-id" }, "reported_missing"],
      [null, {}, "item_not_found"],
      [PAGE, { mode: "unavailable" }, "provider_unavailable"],
      [PAGE, { mode: "truncated" }, "read_truncated"],
      [PAGE, { mode: "twice" }, "malformed"],
      [{ ...PAGE, created_time: "yesterday" }, {}, "malformed"],
      [{ ...PAGE, id: NEW.replace(/-/g, "") }, {}, "malformed"],
    ];
    for (const [page, opts, error] of cases) {
      const { j } = await judge(page, opts);
      expect(j.result).toBe("unknown");
      expect(j.evidence).toMatchObject({ verdict: "unknown", error, failed: null });
    }
  });

  it("a created time or a token time that is not an RFC 3339 string is unknown (#1053)", async () => {
    for (const bad of [[PAGE.created_time], 2027, "2027"]) {
      const { j } = await judge({ ...PAGE, created_time: bad as never });
      expect(j.evidence, JSON.stringify(bad)).toMatchObject({
        verdict: "unknown",
        error: "malformed",
      });
    }
    const f = fakeNotionCreated([PAGE]);
    const params = plan() as never;
    for (const bad of ["not a time", 2026, [T0], "2026"]) {
      const read = await f.port({ token_issued_at: bad as never, reported_object_id: NEW })({
        provider: "notion",
        operation: "created_page",
        params,
        action_id: "a1",
      });
      expect(judgeNotionCreatedPage(params, read).evidence, JSON.stringify(bad)).toMatchObject({
        verdict: "unknown",
        error: "invalid_plan",
      });
    }
  });

  it("a page that answers for another id than the reported one is a broken answer", async () => {
    const f = fakeNotionCreated([PAGE]);
    const params = plan() as never;
    const read = await f.port({ token_issued_at: T0, reported_object_id: NEW })({
      provider: "notion",
      operation: "created_page",
      params,
      action_id: "a1",
    });
    if (read.result !== "ok") return never();
    const other = { ...read, objects: [{ ...(read.objects[0] ?? never()), id: PARENT }] };
    expect(judgeNotionCreatedPage(params, other).evidence.error).toBe("malformed");
  });

  it("a plan that is not one of this adapter's is invalid_plan", () => {
    const read = {
      result: "ok",
      context: { token_issued_at: T0, reported_object_id: NEW },
      objects: [],
      truncated: false,
    } as const;
    for (const bad of [
      null,
      {},
      { ...(plan() as object), title: "" },
      { ...(plan() as object), provider: "stripe" },
    ])
      expect(judgeNotionCreatedPage(bad, read).evidence.error).toBe("invalid_plan");
  });

  it("the evidence holds no title, property name or value (customer content, F1c §8.3)", async () => {
    const canary = "CANARY-7d1f";
    const payload = {
      parent: { page_id: PARENT },
      title: canary,
      properties: { [canary]: canary },
    };
    const page = {
      ...PAGE,
      title: canary,
      properties: { [canary]: { kind: "string" as const, value: canary } },
    };
    for (const p of [page, { ...page, title: "other" }]) {
      const { j } = await judge(p, { payload });
      expect(JSON.stringify(j.evidence)).not.toContain(canary);
    }
  });
});

describe("observe_result (leaving UNKNOWN)", () => {
  const ctx = (ports: Record<string, unknown>) => ({
    org_id: "org-a",
    action_id: "a1",
    snapshot: snap(),
    credential_ref: null,
    ports,
  });
  const observe = async (c: Parameters<NonNullable<typeof adapter.observe_result>>[0]) =>
    (await adapter.observe_result?.(c)) ?? never();
  const port = (f: ReturnType<typeof fakeNotionCreated>, reported: string | null = NEW) => ({
    [CONNECTOR_READ_PORT]: f.port({ token_issued_at: T0, reported_object_id: reported }),
  });

  it("present on a pass, not_seen on a mismatch, inconclusive without a port or an answer", async () => {
    expect(await observe(ctx(port(fakeNotionCreated([PAGE]))))).toMatchObject({
      kind: "present",
      external_action_id: `${NEW}@2026-12-05T10:00:00.000Z`,
    });
    const old = fakeNotionCreated([{ ...PAGE, created_time: "2026-12-05T08:00:00.000Z" }]);
    expect((await observe(ctx(port(old)))).kind).toBe("not_seen");
    expect(await observe(ctx({}))).toEqual({ kind: "inconclusive", code: "no_port" });
    expect(await observe(ctx(port(fakeNotionCreated([PAGE]), null)))).toEqual({
      kind: "inconclusive",
      code: "reported_missing",
    });
  });
});
