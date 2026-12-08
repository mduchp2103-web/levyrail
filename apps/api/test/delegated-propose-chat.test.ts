// F2 (docs/debut/f2-chat-approval-spec.md §3, ADR-013 §2.1): `POST /v1/actions` decides, from the
// type and the payload alone, whether the chat prompts of a pending action may carry buttons, and
// hands that to the proposal. The definition is `buildApprovalMessage(...).buttons`.
// PGlite, all migrations. Tenants A and B, each with chat on and one live private Telegram chat.
import { createHash } from "node:crypto";
import {
  approvalPrompts,
  budgets,
  confirmChatIdentity,
  listChatIdentities,
  redeemChatLinkCode,
  startChatLink,
  withOrg,
  writeNotificationSettings,
} from "@levyrail/db";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chatButtonsFor } from "../src/routes/delegated.js";
import { HOUR, T0, call, setupActions } from "./actions-harness.js";

let t: Awaited<ReturnType<typeof setupActions>>;
type Org = typeof t.A;
const hex = (s: string) => createHash("sha256").update(s).digest("hex");

const chatOn = async (o: Org, externalId: string) => {
  await withOrg(t.db, o.org, (tx) =>
    startChatLink(tx, {
      userId: o.user,
      provider: "telegram",
      codeHmac: hex(externalId),
      ttlSeconds: 600,
    }),
  );
  await redeemChatLinkCode(t.db, {
    provider: "telegram",
    externalId,
    destination: externalId,
    destinationLabel: `@u${externalId}`,
    codeHmac: hex(externalId),
  });
  await withOrg(t.db, o.org, async (tx) => {
    const [i] = await listChatIdentities(tx, { userId: o.user });
    expect(await confirmChatIdentity(tx, { userId: o.user, identityId: i?.id ?? "" })).toBe("live");
    await writeNotificationSettings(tx, {
      userId: o.user,
      chatEnabled: true,
      chatCeiling: null,
      destinations: [],
    });
  });
};

beforeEach(async () => {
  t = await setupActions();
  for (const [o, id] of [
    [t.A, "7001"],
    [t.B, "7002"],
  ] as const) {
    await t.db.insert(budgets).values({ orgId: o.org, currency: "USD", limitMicros: 10_000_000n });
    await chatOn(o, id);
  }
});
afterEach(async () => {
  await t.client.close();
});

const body = (type: string, payload: Record<string, unknown>) => ({
  type,
  payload,
  estimate: { amount_micros: "250000", currency: "USD" },
  expires_at: new Date(T0.getTime() + HOUR).toISOString(),
});
const propose = async (o: Org, idem: string, b: ReturnType<typeof body>) => {
  const r = await call(t.app, "POST", "/v1/actions", await t.agentKey(o), b, idem);
  expect(r.status).toBe(201);
  return ((await r.json()) as { action_id: string }).action_id;
};
const prompts = (actionId: string) =>
  t.db.select().from(approvalPrompts).where(eq(approvalPrompts.actionId, actionId));

const HTTP = { method: "POST", url: "https://api.example.com/v1/orders", summary: "An order" };

describe("the chat buttons of a delegated proposal", () => {
  it("a type of the table with its decisive fields shown in full gets a prompt with buttons, in its own org only", async () => {
    const a = await propose(t.A, "k1", body("http.request", HTTP));
    const b = await propose(t.B, "k1", body("http.request", HTTP));
    const pa = await prompts(a);
    const pb = await prompts(b);
    expect(pa.map((p) => [p.orgId, p.withButtons])).toEqual([[t.A.org, true]]);
    expect(pb.map((p) => [p.orgId, p.withButtons])).toEqual([[t.B.org, true]]);
  });

  it("a type outside the table gets a prompt without buttons", async () => {
    const custom = await propose(t.A, "k1", body("custom.send_note", { to: "ops", text: "hi" }));
    expect((await prompts(custom)).map((p) => p.withButtons)).toEqual([false]);
  });

  it("only the type and the payload decide; an input the renderer refuses means no buttons", () => {
    const ok = body("http.request", HTTP);
    expect(chatButtonsFor(ok)).toBe(true);
    expect(chatButtonsFor({ ...ok, estimate: { amount_micros: "x", currency: "??" } })).toBe(true);
    expect(chatButtonsFor({ ...ok, expires_at: "never" })).toBe(true);
    expect(chatButtonsFor({ ...ok, type: "Not A Type" })).toBe(false);
    // a decisive field that cannot be shown in full: a query string (ADR-013 §2.2)
    expect(
      chatButtonsFor(body("http.request", { ...HTTP, url: "https://api.example.com/o?all=1" })),
    ).toBe(false);
    expect(chatButtonsFor(body("stripe.refund", { payment_intent: "pi_1" }))).toBe(false);
  });
});
