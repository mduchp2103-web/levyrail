// LEV-014, issue #404 (C4's review of #394, F5): the reason of a cancellation ends in an
// append-only event and in the public receipt, which shows readable text only. It is checked at
// input with the same `freeText(500)` the receipt reads it with, and stored after NFC. Tenants A
// and B (two sites each).
import { ActionReceiptV1 } from "@levyrail/contracts/api";
import { actionEvents } from "@levyrail/db";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HOUR, T0, call, setupActions } from "./actions-harness.js";

let t: Awaited<ReturnType<typeof setupActions>>;
beforeEach(async () => {
  t = await setupActions();
});
afterEach(async () => {
  await t.client.close();
});

type Org = typeof t.A;
let n = 0;
/** A proposed (pending) action of `o`, by its agent key. */
async function propose(o: Org) {
  const key = await t.agentKey(o);
  const idem = `c-${String(++n)}`;
  const w = (await (
    await call(t.app, "POST", "/v1/workflows", key, { site_id: o.sites[0] }, `w-${idem}`)
  ).json()) as { workflow_id: string };
  const a = (await (
    await call(
      t.app,
      "POST",
      "/v1/actions",
      key,
      {
        workflow_id: w.workflow_id,
        title: "Title",
        content: idem,
        expires_at: new Date(T0.getTime() + HOUR).toISOString(),
      },
      idem,
    )
  ).json()) as { action_id: string };
  return { id: a.action_id, key };
}
const cancel = (a: { id: string; key: string }, body: unknown) =>
  call(t.app, "POST", `/v1/actions/${a.id}/cancel`, a.key, body);
const reasons = async (id: string) =>
  (await t.db.select().from(actionEvents).where(eq(actionEvents.actionId, id)))
    .filter((e) => e.toStatus === "CANCELLED")
    .map((e) => e.reason);

describe("the reason of a cancellation is readable text, or none", () => {
  it.each([
    ["blank", ""],
    ["spaces only", "   "],
    ["a control character", "a\u0001b"],
    ["a bidirectional override", "a‮b"],
    ["over 500 characters", "x".repeat(501)],
  ])("%s is 400 and nothing is cancelled", async (_name, reason) => {
    const a = await propose(t.A);
    const res = await cancel(a, { reason });
    expect(res.status).toBe(400);
    expect(await reasons(a.id)).toEqual([]);
    // The action can still be cancelled with a good reason.
    expect((await cancel(a, { reason: "changed my mind" })).status).toBe(200);
  });

  it("none, null or absent are accepted; a good reason is stored after NFC and shown", async () => {
    for (const body of [{}, { reason: null }]) {
      const a = await propose(t.A);
      expect((await cancel(a, body)).status).toBe(200);
      expect(await reasons(a.id)).toEqual([null]);
    }
    // 500 characters once composed (1000 code points before).
    const composed = "é".repeat(500);
    const a = await propose(t.B);
    expect((await cancel(a, { reason: "é".repeat(500) })).status).toBe(200);
    expect(await reasons(a.id)).toEqual([composed]);
    const receipt = await call(t.app, "GET", `/v1/actions/${a.id}/receipt`, await t.humanKey(t.B));
    expect(receipt.status).toBe(200);
    const parsed = ActionReceiptV1.parse(await receipt.json());
    expect(parsed.events.map((e) => e.reason)).toContain(composed);
  });

  it("an old row whose stored reason is not readable still has a receipt, with reason null", async () => {
    const a = await propose(t.A);
    expect((await cancel(a, { reason: "ok" })).status).toBe(200);
    // What the database accepted before this check: only the owner can change the row now.
    await t.client.exec(`alter table action_events disable trigger user;
      update action_events set reason = E'a\\u0001b' where to_status = 'CANCELLED';
      alter table action_events enable trigger user;`);
    const receipt = await call(t.app, "GET", `/v1/actions/${a.id}/receipt`, await t.humanKey(t.A));
    expect(receipt.status).toBe(200);
    const parsed = ActionReceiptV1.parse(await receipt.json());
    expect(parsed.events.filter((e) => e.to === "CANCELLED").map((e) => e.reason)).toEqual([null]);
  });
});
