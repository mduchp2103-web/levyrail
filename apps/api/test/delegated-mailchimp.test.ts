// `mailchimp.create_campaign` is in the API's registry (docs/connectors/mailchimp.md): a proposal is
// no longer refused as an unknown action type, plans the one `connector_read`, and is delegated. Its
// payload is checked by its adapter, so a bad one is `422 invalid_payload`.
// PGlite, all migrations. Tenants A and B, two sites each, one budget each (USD).
import { actions, budgets, costReservations } from "@levyrail/db";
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
const TYPE = "mailchimp.create_campaign";
const json = async (r: Response) => (await r.json()) as Record<string, unknown>;
const PAYLOAD = { list_id: "a1b2c3d4e5", subject_line: "December newsletter" };
const propose = async (
  o: Org,
  idem: string,
  payload: Record<string, unknown> = PAYLOAD,
  type = TYPE,
) =>
  call(
    t.app,
    "POST",
    "/v1/actions",
    await t.agentKey(o),
    {
      type,
      payload,
      estimate: { amount_micros: "0", currency: "USD" },
      expires_at: new Date(T0.getTime() + HOUR).toISOString(),
    },
    idem,
  );
const rows = (o: Org) => t.db.select().from(actions).where(eq(actions.orgId, o.org));

describe("proposing a Mailchimp campaign draft", () => {
  it("is accepted, delegated, and plans the one connector_read, per org", async () => {
    const r = await propose(t.A, "a-1");
    expect(r.status).toBe(201);
    const [a] = await t.db
      .select()
      .from(actions)
      .where(eq(actions.id, (await json(r)).action_id as string));
    expect(a?.type).toBe(TYPE);
    expect(a?.executionMode).toBe("delegated");
    expect(a?.plannedChecks).toEqual(["connector_read"]);
    expect(a?.orgId).toBe(t.A.org);
    // The estimate is 0 (spec §2): the org holds nothing on its budget.
    const held = await t.db
      .select()
      .from(costReservations)
      .where(eq(costReservations.orgId, t.A.org));
    expect(held.reduce((s, h) => s + h.amountMicros, 0n)).toBe(0n);
    expect(await rows(t.B)).toEqual([]);
    expect((await propose(t.B, "b-1")).status).toBe(201);
    expect(await rows(t.B)).toHaveLength(1);
    expect(await rows(t.A)).toHaveLength(1);
  });

  it("a bad payload is 422 invalid_payload and stores nothing", async () => {
    for (const [name, payload] of [
      ["unknown field", { ...PAYLOAD, send_at: "2027-03-05T10:00:00Z" }],
      ["missing subject", { list_id: PAYLOAD.list_id }],
      ["list id not lower-case", { ...PAYLOAD, list_id: "A1B2C3D4E5" }],
      ["two-line subject", { ...PAYLOAD, subject_line: "December\nnewsletter" }],
      ["account not a UUID", { ...PAYLOAD, account: "us19" }],
    ] as const) {
      const r = await propose(t.A, `bad-${name}`, payload);
      expect(r.status, name).toBe(422);
      expect((await json(r)).code, name).toBe("invalid_payload");
    }
    expect(await rows(t.A)).toEqual([]);
  });

  it("a type that no adapter has is still refused as unknown", async () => {
    const r = await propose(t.A, "unknown-1", PAYLOAD, "mailchimp.send_campaign");
    expect(r.status).toBe(422);
    expect((await json(r)).code).toBe("unknown_action_type");
  });
});
