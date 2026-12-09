// docs/debut/f1-connectors-spec.md §2, §2a, §4a, §8: `notion.update_page`. Pure, like the refunds;
// it has its own judge, because a page update is not a refund: the page is the payload's, every
// named property must hold the proposed value, and the time check is by the minute.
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
  NOTION_UPDATE_PAGE_ERROR_CODES,
  judgeNotionPage,
  notionUpdatePageAdapter as adapter,
  shopifyRefundAdapter,
  stripeRefundAdapter,
} from "../src/index.js";
import { type FakeNotionPage, fakeNotion } from "./support/fake-notion.js";

const never = (): never => {
  throw new Error("expected a value");
};
const omit = (o: Record<string, unknown>, ...keys: string[]) =>
  Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));

const PAGE = "59833787-2cf9-4fdf-8782-e53db20768a5";
const ok = { page_id: PAGE, properties: { Status: "Done", Count: 3, Paid: true } };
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

describe("notion.update_page prepare", () => {
  it("accepts the payload and names schema, target and host (api.notion.com)", () => {
    expect(prepare(ok)).toEqual({
      payload_schema: "levyrail.notion_update_page.v1",
      payload: ok,
      target: { host: "api.notion.com", url: `https://api.notion.com/v1/pages/${PAGE}` },
    });
    const acct = "11111111-1111-4111-8111-111111111111";
    expect(prepare({ ...ok, account: acct }).payload).toMatchObject({ account: acct });
  });

  it("refuses with a code of the closed list, at the path", () => {
    expect(refused({ ...ok, extra: 1 })).toBe("unknown_field $.extra");
    expect(refused(omit(ok, "page_id"))).toBe("missing_field $.page_id");
    expect(refused(omit(ok, "properties"))).toBe("missing_field $.properties");
    expect(refused({ ...ok, account: "acct_1" })).toBe("invalid_account $.account");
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
    ])
      expect(refused({ ...ok, page_id: bad }), String(bad)).toBe("invalid_page $.page_id");
  });

  it("properties: 1 to 50 keys, each a string, an integer or a boolean (no float, null, list or object)", () => {
    const many = (n: number) =>
      Object.fromEntries(Array.from({ length: n }, (_, i) => [`p${i}`, i]));
    expect(prepare({ ...ok, properties: many(50) })).toBeDefined();
    expect(refused({ ...ok, properties: many(51) })).toBe("invalid_properties $.properties");
    expect(refused({ ...ok, properties: {} })).toBe("invalid_properties $.properties");
    for (const bad of [[], "Status", null, 5, true])
      expect(refused({ ...ok, properties: bad }), String(bad)).toBe(
        "invalid_properties $.properties",
      );
    for (const bad of [null, [1], { a: 1 }, [], { nested: { x: "y" } }])
      expect(refused({ ...ok, properties: { Status: bad } }), JSON.stringify(bad)).toBe(
        "invalid_properties $.properties.Status",
      );
  });

  it("a float or an integer that is not safe is invalid_properties (it cannot be compared exactly)", () => {
    // `canonicalPayload` already refuses a float, so the adapter gets it only from a caller that
    // skipped it: the adapter says so too, and never reads a float as a decimal string.
    const raw = (v: unknown) => {
      try {
        adapter.prepare({ page_id: PAGE, properties: { Count: v } } as never);
      } catch (e) {
        if (e instanceof AdapterPayloadError) return `${e.code} ${e.path}`;
        throw e;
      }
      return "accepted";
    };
    for (const bad of [1.5, 2 ** 53, -(2 ** 53), Number.NaN, Number.POSITIVE_INFINITY])
      expect(raw(bad), String(bad)).toBe("invalid_properties $.properties.Count");
    expect(raw(-7)).toBe("accepted");
    expect(raw(0)).toBe("accepted");
  });

  it("a name is 1 to 100 readable characters; a text value at most 2000, and may be empty", () => {
    expect(prepare({ ...ok, properties: { ["é".repeat(100)]: "x" } })).toBeDefined();
    for (const bad of ["", "x".repeat(101), "bad\u0000name", "tab\tname"])
      expect(refused({ ...ok, properties: { [bad]: "x" } }), JSON.stringify(bad)).toBe(
        `invalid_properties $.properties.${bad}`,
      );
    expect(prepare({ ...ok, properties: { Notes: "" } })).toBeDefined();
    expect(prepare({ ...ok, properties: { Notes: "é".repeat(2000) } })).toBeDefined();
    expect(prepare({ ...ok, properties: { Notes: "line\nbreak\ttab" } })).toBeDefined();
    for (const bad of ["x".repeat(2001), "bad\u0000value", "bell\u0007"])
      expect(refused({ ...ok, properties: { Notes: bad } }), JSON.stringify(bad)).toBe(
        "invalid_properties $.properties.Notes",
      );
  });

  it("every code it can raise is in the published closed list", () => {
    expect([...NOTION_UPDATE_PAGE_ERROR_CODES].sort()).toEqual(
      [
        "invalid_account",
        "invalid_page",
        "invalid_properties",
        "missing_field",
        "unknown_field",
      ].sort(),
    );
  });
});

describe("notion.update_page estimate (spec §2a)", () => {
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
    action_type: "notion.update_page",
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

describe("notion.update_page verification plan and registry", () => {
  it("the plan names the page and the expected kind and decimal string of each property", () => {
    expect(adapter.verification_plan(snap())).toEqual([
      {
        check: "connector_read",
        params: {
          provider: "notion",
          page: { id: PAGE },
          properties: {
            Count: { kind: "number", value: "3" },
            Paid: { kind: "boolean", value: "true" },
            Status: { kind: "string", value: "Done" },
          },
        },
      },
    ]);
    expect(
      adapter.verification_plan(snap({ ...ok, properties: { N: -12, F: false } }))[0]?.params,
    ).toMatchObject({
      properties: { N: { kind: "number", value: "-12" }, F: { kind: "boolean", value: "false" } },
    });
    expect(adapter.verification_plan({ ...snap(), payload_schema: "levyrail.custom.v1" })).toEqual(
      [],
    );
  });

  it("registers next to the refunds as a delegated-only adapter", () => {
    const reg = createRegistry([stripeRefundAdapter, shopifyRefundAdapter, adapter]);
    expect(reg.resolve("notion.update_page", "delegated")).toBe(adapter);
    expect(reg.resolve("notion.update_page", "managed")).toEqual({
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

const T0 = "2026-12-05T10:00:40.000Z"; // the token was issued in the minute 10:00
const PAGE_OBJ: FakeNotionPage = {
  id: PAGE,
  last_edited_time: "2026-12-05T10:01:00.000Z",
  properties: {
    Status: { kind: "string", value: "Done" },
    Count: { kind: "number", value: "3" },
    Paid: { kind: "boolean", value: "true" },
    Secret: { kind: "string", value: "customer content that is not named" },
  },
};

describe("what a read proves (spec §4a)", () => {
  const plan = () => (adapter.verification_plan(snap())[0] ?? never()).params;
  const req = () => ({
    provider: "notion" as const,
    operation: "page" as const,
    params: plan() as never,
    action_id: "a1",
  });
  const read = async (f: ReturnType<typeof fakeNotion>, issued = T0) =>
    judgeNotionPage(
      plan(),
      await f.port({ token_issued_at: issued, reported_object_id: null })(req()),
    );

  it("passes when every named property holds the value and the page was edited after the token", async () => {
    const f = fakeNotion([PAGE_OBJ]);
    const r = await read(f);
    expect(r.result).toBe("pass");
    expect(r.evidence).toMatchObject({
      provider: "notion",
      verdict: "pass",
      // one edit of one page verifies one action: the evidence key carries the edit time
      object_id: `${PAGE}@2026-12-05T10:01:00.000Z`,
      object_status: "active",
      last_edited_time: "2026-12-05T10:01:00.000Z",
      properties_checked: "3",
      failed: null,
      error: null,
    });
    // one GET of the payload's page, asking for exactly the named properties
    expect(f.calls.map((c) => ({ ...c, names: [...c.names].sort() }))).toEqual([
      {
        method: "GET",
        host: "api.notion.com",
        path: `/v1/pages/${PAGE}`,
        names: ["Count", "Paid", "Status"],
      },
    ]);
  });

  it("the evidence holds ids, status, count and times only: never a property name or value", async () => {
    const r = await read(fakeNotion([PAGE_OBJ]));
    const text = JSON.stringify(r.evidence);
    for (const leak of ["Done", "Status", "Secret", "customer content", "Count"])
      expect(text, leak).not.toContain(leak);
  });

  it("the time is by the minute: an edit in the minute of the token passes, one before it does not", async () => {
    const same = await read(
      fakeNotion([{ ...PAGE_OBJ, last_edited_time: "2026-12-05T10:00:00.000Z" }]),
    );
    expect(same.result).toBe("pass"); // the stated one-minute window (Notion rounds to the minute)
    const earlier = await read(
      fakeNotion([{ ...PAGE_OBJ, last_edited_time: "2026-12-05T09:59:00.000Z" }]),
    );
    expect(earlier.result).toBe("fail");
    expect(earlier.evidence).toMatchObject({
      verdict: "mismatch",
      failed: "object_older_than_token",
    });
    // 59 s into the minute before the token's minute is still before it
    const edge = await read(
      fakeNotion([{ ...PAGE_OBJ, last_edited_time: "2026-12-05T10:00:59.999Z" }]),
      "2026-12-05T10:01:05.000Z",
    );
    expect(edge.evidence).toMatchObject({ failed: "object_older_than_token" });
  });

  it("an edit time that is not an RFC 3339 string is unknown malformed, never a verdict (#1053)", async () => {
    for (const bad of [
      [PAGE_OBJ.last_edited_time],
      2027,
      Date.parse("2026-12-05T10:01:00Z"),
      "2027",
    ]) {
      const r = await read(fakeNotion([{ ...PAGE_OBJ, last_edited_time: bad as never }]));
      expect(r.result, JSON.stringify(bad)).toBe("unknown");
      expect(r.evidence).toMatchObject({ verdict: "unknown", error: "malformed", object_id: null });
      expect(r.evidence.last_edited_time).toBeNull();
    }
  });

  it("an unreadable token time is unknown invalid_plan, never a verdict (#1053)", async () => {
    for (const bad of ["not a time", 2026, [T0], "2026"]) {
      const r = await read(fakeNotion([PAGE_OBJ]), bad as never);
      expect(r.result, JSON.stringify(bad)).toBe("unknown");
      expect(r.evidence).toMatchObject({ verdict: "unknown", error: "invalid_plan" });
    }
  });

  it("values that were already equal, on a page not edited since the token, are not proof", async () => {
    const r = await read(
      fakeNotion([{ ...PAGE_OBJ, last_edited_time: "2026-12-05T08:00:00.000Z" }]),
    );
    expect(r.result).toBe("fail");
    expect(r.evidence).toMatchObject({ failed: "object_older_than_token" });
  });

  it("never VERIFIED: a wrong value, a missing property, another kind, an archived page", async () => {
    const cases: [Partial<FakeNotionPage>, string, string][] = [
      [
        { properties: { ...PAGE_OBJ.properties, Status: { kind: "string", value: "Todo" } } },
        "properties",
        "wrong value",
      ],
      [
        { properties: { ...PAGE_OBJ.properties, Count: { kind: "number", value: "30" } } },
        "properties",
        "number differs",
      ],
      [
        { properties: { ...PAGE_OBJ.properties, Count: { kind: "string", value: "3" } } },
        "properties",
        "kind differs",
      ],
      [
        { properties: { ...PAGE_OBJ.properties, Paid: { kind: "boolean", value: "false" } } },
        "properties",
        "boolean differs",
      ],
      [
        { properties: { Status: { kind: "string", value: "Done" } } },
        "properties",
        "a property is missing",
      ],
      [{ archived: true }, "status", "archived"],
    ];
    for (const [patch, failed, why] of cases) {
      const r = await read(fakeNotion([{ ...PAGE_OBJ, ...patch }]));
      expect(r.result, why).toBe("fail");
      expect(r.evidence, why).toMatchObject({ verdict: "mismatch", failed, error: null });
    }
  });

  it("a page that is not the payload's is caught even if the port answers it", async () => {
    const f = fakeNotion([PAGE_OBJ]);
    const ok1 = await f.port({ token_issued_at: T0, reported_object_id: null })(req());
    const lying =
      ok1.result === "ok"
        ? {
            ...ok1,
            objects: ok1.objects.map((o) => ({ ...o, id: "00000000-0000-4000-8000-000000000000" })),
          }
        : ok1;
    const w = judgeNotionPage(plan(), lying);
    expect(w.result).toBe("fail");
    expect(w.evidence).toMatchObject({ failed: "wrong_parent" });
    // two objects are not one page either
    const two = ok1.result === "ok" ? { ...ok1, objects: [...ok1.objects, ...ok1.objects] } : ok1;
    expect(judgeNotionPage(plan(), two).result).toBe("unknown");
  });

  it("no answer is unknown, never a fail: no credential, provider down, a cut value, no such page", async () => {
    for (const [mode, error] of [
      ["no_credential", "no_credential"],
      ["unavailable", "provider_unavailable"],
      ["truncated", "read_truncated"],
    ] as const) {
      const f = fakeNotion([PAGE_OBJ]);
      f.state.mode = mode;
      const r = await read(f);
      expect(r.result).toBe("unknown");
      expect(r.evidence).toMatchObject({ verdict: "unknown", error });
    }
    const none = await read(fakeNotion([]));
    expect(none.result).toBe("unknown");
    expect(none.evidence).toMatchObject({ verdict: "unknown", error: "page_not_found" });
  });

  it("a plan that is not Notion's concludes nothing", () => {
    const r = judgeNotionPage(
      { provider: "stripe" },
      { result: "unavailable", code: "read_failed" },
    );
    expect(r.result).toBe("unknown");
    expect(r.evidence).toMatchObject({ error: "invalid_plan" });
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
  const port = (f: ReturnType<typeof fakeNotion>) => ({
    [CONNECTOR_READ_PORT]: f.port({ token_issued_at: T0, reported_object_id: null }),
  });

  it("present on a pass, not_seen on a mismatch, inconclusive without a port or an answer", async () => {
    expect(await observe(ctx(port(fakeNotion([PAGE_OBJ]))))).toMatchObject({
      kind: "present",
      external_action_id: `${PAGE}@2026-12-05T10:01:00.000Z`,
    });
    const old = fakeNotion([{ ...PAGE_OBJ, last_edited_time: "2026-12-05T08:00:00.000Z" }]);
    expect((await observe(ctx(port(old)))).kind).toBe("not_seen");
    expect(await observe(ctx({}))).toEqual({ kind: "inconclusive", code: "no_port" });
    const down = fakeNotion([PAGE_OBJ]);
    down.state.mode = "unavailable";
    expect(await observe(ctx(port(down)))).toEqual({
      kind: "inconclusive",
      code: "provider_unavailable",
    });
  });
});
