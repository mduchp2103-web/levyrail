// REAL POSTGRES: the worker builds the body of a webhook from its own `LEVYRAIL_APP_ORIGIN` (ADR-028
// §2.3, AC-B2): `receipt_url` is added at send, and while the origin is not set the types that need
// it wait (the delivery closes `retry`, nothing is sent). Two orgs, an event each.
import { randomBytes } from "node:crypto";
import { WebhookBody } from "@levyrail/contracts/api";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
  type Db,
  type SendWebhook,
  enqueueEvent,
  kekFromBytes,
  outboxDeliveries,
  registerWebhookEndpoint,
  uuidv7,
  withOrg,
} from "@levyrail/db";
import { createOrg, createUser } from "../../../packages/db/test/fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { loadConfig } from "../src/index.js";
import { webhookSendSettings } from "../src/main.js";

const key = randomBytes(32);
const kek = kekFromBytes(key);
const env = { LEVYRAIL_PII_KEK: key.toString("base64") };
const ORIGIN = "https://app.example.com";

describePg("the worker builds the webhook body (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const orgs = { A: "", B: "" };
  const actions = { A: uuidv7(), B: uuidv7() };
  const firstActions = { ...actions };
  const event = (a: string) => ({
    schema: "levyrail.webhook.v1",
    id: `approval:${a}`,
    type: "action.approval_requested",
    occurred_at: new Date().toISOString(),
    action_id: a,
    action_type: "cms.publish_post",
    state: "PENDING",
  });

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      const id = await createOrg(pgx.admin, k);
      orgs[k] = id;
      const user = await createUser(pgx.admin, id);
      await withOrg(app, id, async (tx) => {
        await registerWebhookEndpoint(
          tx,
          kek,
          id,
          `https://${k.toLowerCase()}.example/h`,
          ["action.approval_requested"],
          user,
        );
        await enqueueEvent(tx, id, event(actions[k]), new Date(Date.now() - 60_000));
      });
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  const statuses = async (org: string) =>
    (await withOrg(app, org, (tx) => tx.select().from(outboxDeliveries)))
      .sort((a, b) => a.seq - b.seq)
      .map((r) => r.status);

  it("without a valid origin the sender is off and the deliveries wait; with it each body carries its own org's receipt address", async () => {
    const seen: string[] = [];
    const send: SendWebhook = (req) => {
      seen.push(req.body);
      return Promise.resolve({ kind: "response", status: 204, retryAfter: null });
    };
    // No LEVYRAIL_APP_ORIGIN, or one that is not https://host: the sender is off, said once, and
    // nothing is claimed, sent or closed (a delivery closed retry for it would run out its 24 hours
    // and count toward switching a customer's endpoint off).
    const errors: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((m: unknown) => {
      errors.push(String(m));
    });
    try {
      for (const bad of [
        null,
        "http://app.example.com",
        "https://app.example.com/",
        " https://app.example.com",
      ])
        expect(
          webhookSendSettings({ devPrivateHosts: [], appOrigin: bad }, env, send),
        ).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
    expect(errors).toHaveLength(4);
    expect(errors.join("\n")).not.toContain("app.example.com");
    expect(seen).toEqual([]);
    expect(await statuses(orgs.A)).toEqual(["pending"]);
    expect(await statuses(orgs.B)).toEqual(["pending"]);
    // The same two orgs get new events (a retry is due later, by its backoff); the origin is set.
    for (const k of ["A", "B"] as const) {
      actions[k] = uuidv7();
      await withOrg(app, orgs[k], (tx) =>
        enqueueEvent(tx, orgs[k], event(actions[k]), new Date(Date.now() - 60_000)),
      );
    }
    const on = webhookSendSettings({ devPrivateHosts: [], appOrigin: ORIGIN }, env, send);
    expect(await on?.run(pgx.worker)).toMatchObject({ delivered: 4, retry: 0 });
    expect(seen).toHaveLength(4);
    // The events that waited while the sender was off go out too.
    for (const k of ["A", "B"] as const)
      expect(seen.some((b) => b.includes(firstActions[k]))).toBe(true);
    for (const [k, other] of [
      ["A", "B"],
      ["B", "A"],
    ] as const) {
      const body = seen.find((b) => b.includes(actions[k])) ?? "";
      expect(JSON.parse(body)).toMatchObject({
        receipt_url: `${ORIGIN}/actions/${actions[k]}/receipt`,
      });
      expect(WebhookBody.safeParse(JSON.parse(body)).success).toBe(true);
      expect(body).not.toContain(actions[other]);
    }
  });
});

it("the config reads LEVYRAIL_APP_ORIGIN on its own: unset is null, and a wrong value is kept for the sender to refuse", () => {
  expect(loadConfig({}).appOrigin).toBeNull();
  expect(loadConfig({ LEVYRAIL_APP_ORIGIN: "" }).appOrigin).toBeNull();
  expect(loadConfig({ LEVYRAIL_APP_ORIGIN: ORIGIN }).appOrigin).toBe(ORIGIN);
  expect(loadConfig({ LEVYRAIL_APP_ORIGIN: "http://app.example.com" }).appOrigin).toBe(
    "http://app.example.com",
  );
});
