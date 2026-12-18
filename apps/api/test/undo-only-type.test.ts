// ADR-020 amendment A1 (§6 item 5, acceptance test 22): a reverse type is proposed only by the
// undo path. `POST /v1/actions` with `notion.archive_page`, which the API registry lists and marks
// `undo_only`, is 422 `invalid_payload` with detail `undo_only_type`, whatever the payload or the
// mode, before the kill switch, and stores nothing. The forward type is still proposable.
// PGlite, all migrations. Tenants A and B, two sites each, one budget each (USD).
import { actions, budgets, setKillSwitch } from "@levyrail/db";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HOUR, T0, call, setupActions } from "./actions-harness.js";

let t: Awaited<ReturnType<typeof setupActions>>;
beforeEach(async () => {
  t = await setupActions();
  for (const o of [t.A, t.B])
    await t.db.insert(budgets).values({ orgId: o.org, currency: "USD", limitMicros: 10_000_000n });
});
afterEach(async () => {
  await t.client.close();
});

type Org = typeof t.A;
const json = async (r: Response) => (await r.json()) as Record<string, unknown>;
const PAGE = "59833787-2cf9-4fdf-8782-e53db20768a5";
const propose = async (o: Org, type: string, idem: string, body: Record<string, unknown>) =>
  call(
    t.app,
    "POST",
    "/v1/actions",
    await t.agentKey(o),
    {
      type,
      estimate: { amount_micros: "0", currency: "USD" },
      expires_at: new Date(T0.getTime() + HOUR).toISOString(),
      ...body,
    },
    idem,
  );
const rows = (o: Org) => t.db.select().from(actions).where(eq(actions.orgId, o.org));

describe("a reverse type at POST /v1/actions (ADR-020 A1)", () => {
  it("notion.archive_page is 422 undo_only_type for any payload or mode, in each org; nothing is stored", async () => {
    for (const o of [t.A, t.B])
      for (const body of [
        { payload: { page_id: PAGE } },
        { payload: { page_id: "not-a-page" } },
        { payload: {} },
        { payload: { page_id: PAGE }, execution_mode: "managed" },
      ]) {
        const r = await propose(o, "notion.archive_page", crypto.randomUUID(), body);
        expect(r.status, JSON.stringify(body)).toBe(422);
        const problem = await json(r);
        expect([problem.code, problem.detail]).toEqual(["invalid_payload", "undo_only_type"]);
      }
    expect(await rows(t.A)).toEqual([]);
    expect(await rows(t.B)).toEqual([]);
    // The forward type of the same provider is proposable.
    const created = await propose(t.A, "notion.create_page", "fwd", {
      payload: { parent: { database_id: PAGE }, title: "Brief", properties: { Status: "Draft" } },
    });
    expect(created.status).toBe(201);
    expect((await rows(t.A)).map((a) => a.type)).toEqual(["notion.create_page"]);
  });

  it("refused before the kill switch of the org", async () => {
    await setKillSwitch(t.db, t.A.org, {
      userId: t.A.user,
      scope: "org",
      apiKeyId: null,
      state: "on",
      reason: "stop",
    });
    const r = await propose(t.A, "notion.archive_page", "ks", { payload: { page_id: PAGE } });
    expect(r.status).toBe(422);
    expect((await json(r)).detail).toBe("undo_only_type");
    const fwd = await propose(t.A, "notion.create_page", "ks2", {
      payload: { parent: { database_id: PAGE }, title: "Brief", properties: {} },
    });
    expect((await json(fwd)).code).toBe("kill_switch_active");
    expect(await rows(t.A)).toEqual([]);
  });
});
