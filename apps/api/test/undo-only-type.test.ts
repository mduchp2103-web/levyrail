// ADR-020 amendment A1 (§6 item 5, acceptance test 22): a reverse type is proposed only by the
// undo path. `POST /v1/actions` with `notion.archive_page` or `cms.unpublish_post`, which the API registry
// lists and marks `undo_only`, is 422 `invalid_payload` with detail `undo_only_type` for an agent's real key,
// whatever the payload (also one that fails canonicalisation) or the mode, before the kill switch,
// and stores nothing. A sandbox key keeps ADR-014 §2.4 (`sandbox_type_unsupported`). The forward
// type is still proposable.
// PGlite, all migrations. Tenants A and B, two sites each, one budget each (USD).
import { actions, budgets, createApiKey, setKillSwitch } from "@levyrail/db";
import { loadTokenKeys } from "@levyrail/actions-core";
import { createApp } from "../src/app.js";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HOUR, PEPPER, T0, call, setupActions } from "./actions-harness.js";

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
  it("cms.unpublish_post, the managed reverse type, is 422 undo_only_type in each org; nothing is stored", async () => {
    for (const o of [t.A, t.B])
      for (const mode of ["managed", "delegated"]) {
        const r = await propose(o, "cms.unpublish_post", crypto.randomUUID(), {
          payload: { post_id: "1" },
          execution_mode: mode,
        });
        expect(r.status, mode).toBe(422);
        const problem = await json(r);
        expect([problem.code, problem.detail]).toEqual(["invalid_payload", "undo_only_type"]);
      }
    expect(await rows(t.A)).toEqual([]);
    expect(await rows(t.B)).toEqual([]);
  });

  it("notion.archive_page is 422 undo_only_type for any payload or mode, in each org; nothing is stored", async () => {
    for (const o of [t.A, t.B])
      for (const body of [
        { payload: { page_id: PAGE } },
        { payload: { page_id: "not-a-page" } },
        { payload: {} },
        { payload: { page_id: PAGE }, execution_mode: "managed" },
        // Refused before canonicalisation: a payload that would fail it still names the reason.
        { payload: { page_id: 1.5 } },
        { payload: { page_id: "\ud800" } },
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

  it("slack.delete_message is 422 undo_only_type in each org, for a real payload too; slack.post_message is proposable", async () => {
    for (const o of [t.A, t.B])
      for (const body of [
        { payload: { channel: "C0123456789", ts: "1765000000.000100" } },
        { payload: { channel: "C0123456789", ts: "1765000000.000100" }, execution_mode: "managed" },
        { payload: {} },
      ]) {
        const r = await propose(o, "slack.delete_message", crypto.randomUUID(), body);
        expect(r.status, JSON.stringify(body)).toBe(422);
        const problem = await json(r);
        expect([problem.code, problem.detail]).toEqual(["invalid_payload", "undo_only_type"]);
      }
    expect(await rows(t.A)).toEqual([]);
    expect(await rows(t.B)).toEqual([]);
    const posted = await propose(t.B, "slack.post_message", "fwd", {
      payload: { channel: "C0123456789", text_sha256: "a".repeat(64), summary: "Launch" },
    });
    expect(posted.status).toBe(201);
    expect((await rows(t.B)).map((a) => a.type)).toEqual(["slack.post_message"]);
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
  it("a sandbox key keeps ADR-014 §2.4: sandbox_type_unsupported, as for every other type", async () => {
    const app = createApp({
      db: t.db,
      apiKey: { pepper: PEPPER },
      logger: { error: () => undefined },
      cmsReader: t.cms,
      now: () => T0,
      tokenKeys: loadTokenKeys({
        LEVYRAIL_TOKEN_KEYS: `k1=${Buffer.alloc(32, 1).toString("base64url")}`,
        LEVYRAIL_TOKEN_ACTIVE_KID: "k1",
      }),
      sandboxBudgetLimitMicros: 600_000n,
    });
    for (const o of [t.A, t.B]) {
      const { key } = await createApiKey(t.db, o.org, ["actions:write"], {
        pepper: PEPPER,
        agentId: o.agent,
        sandbox: true,
      });
      for (const type of ["notion.archive_page", "notion.create_page"]) {
        const r = await call(
          app,
          "POST",
          "/v1/actions",
          key,
          {
            type,
            payload: { page_id: PAGE },
            estimate: { amount_micros: "0", currency: "USD" },
            expires_at: new Date(T0.getTime() + HOUR).toISOString(),
          },
          crypto.randomUUID(),
        );
        expect([r.status, (await json(r)).code], type).toEqual([422, "sandbox_type_unsupported"]);
      }
      expect(await rows(o)).toEqual([]);
    }
  });
});
