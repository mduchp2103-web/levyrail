// ADR-028 §2.3, AC-B1 and AC-B2: the sender builds the body from the stored event. `receipt_url` is
// added from the worker's app origin and the action id, never stored; a body that is not the
// contract's, or an origin that is missing or not an https address, is never sent (the delivery
// closes `retry`). Two orgs: an event of one never takes the other's address or id.
import { randomBytes } from "node:crypto";
import { verifyWebhook } from "@levyrail/contracts";
import { WebhookBody } from "@levyrail/contracts/api";
import { beforeEach, describe, expect, it } from "vitest";
import {
  type Db,
  type OutboxEvent,
  type SendWebhook,
  claimDueDeliveriesAt,
  deliver,
  enqueueEvent,
  kekFromBytes,
  outboxDeliveries,
  registerWebhookEndpoint,
  withOrg,
  uuidv7,
} from "../src/index.js";
import { webhookBodyText } from "../src/events/webhook-body.js";
import { createOrg, createUser } from "./fixtures.js";
import { freshPglite } from "./pglite.js";

const kek = kekFromBytes(randomBytes(32));
const t0 = new Date("2026-12-18T10:00:00Z");
const ORIGIN = "https://app.example.com";
let db: Db;
beforeEach(async () => {
  ({ db } = await freshPglite());
});

const STATE: Record<string, string> = {
  "action.approval_requested": "PENDING",
  "action.authorization": "AUTHORIZED",
  "action.execution": "SUCCEEDED",
  "action.verification": "VERIFIED",
};
const stored = (type: string, action = uuidv7()): OutboxEvent => {
  const common = { schema: "levyrail.webhook.v1", type, occurred_at: "2026-12-18T09:59:59.123Z" };
  switch (type) {
    case "action.verification_mismatch":
      return {
        ...common,
        id: `mismatch:${action}`,
        action_id: action,
        claimed_by: "report",
        failed_checks: ["public_url"],
      };
    case "kill_switch.changed": {
      const id = uuidv7();
      return {
        ...common,
        id: `kill_switch:${id}:${uuidv7()}`,
        kill_switch_id: id,
        scope: "org",
        state: "on",
      };
    }
    case "webhook.ping":
      return { ...common, id: `ping:${uuidv7()}` };
    default:
      return {
        ...common,
        id: `${type.slice("action.".length)}:${uuidv7()}`,
        action_id: action,
        action_type: "cms.publish_post",
        state: STATE[type] ?? "SUCCEEDED",
      };
  }
};
// An approval is named by its action, the other action types by their ledger row.
const approval = (action: string): OutboxEvent => ({
  ...stored("action.approval_requested", action),
  id: `approval:${action}`,
});

/** One org with an endpoint for every event, and the event queued; the claim of its delivery. */
async function queued(name: string, ev: OutboxEvent) {
  const id = await createOrg(db, name);
  const user = await createUser(db, id);
  const ep = await withOrg(db, id, (tx) => registerWebhookEndpoint(tx, kek, id, `https://${name}.example/h`, [ev.type], user)); // prettier-ignore
  await enqueueEvent(db, id, ev, t0);
  const [claim] = (await claimDueDeliveriesAt(db, 10, t0)).filter((c) => c.orgId === id);
  if (claim === undefined) throw new Error("nothing due");
  return Object.assign(claim, { secret: ep.secret });
}
const sent: { body: string; headers: Record<string, string> }[] = [];
const send: SendWebhook = (req) => {
  sent.push({ body: req.body, headers: req.headers });
  return Promise.resolve({ kind: "response", status: 200, retryAfter: null });
};
beforeEach(() => {
  sent.length = 0;
});

describe("webhookBodyText (AC-B1, AC-B2)", () => {
  const types = [
    "action.approval_requested",
    "action.authorization",
    "action.execution",
    "action.verification",
    "action.verification_mismatch",
  ] as const;
  it("adds receipt_url to the five action types, from the origin and the action id, and the result is a body of v1", () => {
    for (const type of types) {
      const action = uuidv7();
      const ev = type === "action.approval_requested" ? approval(action) : stored(type, action);
      const body = JSON.parse(webhookBodyText(ev, ORIGIN)) as Record<string, unknown>;
      expect(body["receipt_url"]).toBe(`${ORIGIN}/actions/${action}/receipt`);
      expect(WebhookBody.safeParse(body).success).toBe(true);
    }
  });
  it("adds nothing to a kill switch or a ping, whose bodies hold no address", () => {
    for (const type of ["kill_switch.changed", "webhook.ping"]) {
      const ev = stored(type);
      const text = webhookBodyText(ev, null);
      expect(JSON.parse(text)).toEqual(ev);
      expect(text).not.toContain("receipt_url");
    }
  });
  it("replaces a stored receipt_url, never trusts it", () => {
    const action = uuidv7();
    const ev = { ...approval(action), receipt_url: "https://evil.example/x" };
    const body = JSON.parse(webhookBodyText(ev, ORIGIN)) as Record<string, unknown>;
    expect(body["receipt_url"]).toBe(`${ORIGIN}/actions/${action}/receipt`);
    // On a type that has no address, a stored one is refused, not passed on.
    expect(() =>
      webhookBodyText(
        { ...stored("kill_switch.changed"), receipt_url: "https://x.example/a" },
        ORIGIN,
      ),
    ).toThrow(RangeError);
  });
  it("throws, so nothing is sent, when the origin is unset for a type that needs it, or is not an https address", () => {
    const ev = approval(uuidv7());
    expect(() => webhookBodyText(ev, null)).toThrow(RangeError);
    for (const bad of [
      "https://app.example.com/",
      "https://app.example.com/foo",
      " https://app.example.com",
      "https://app.example.com ",
      "http://localhost:3000",
      "http://app.example.com",
      "https://user:pw@app.example.com",
      "https://app.example.com/?q=1",
      "https://app.example.com/#f",
      "app.example.com",
      "",
    ])
      expect(() => webhookBodyText(ev, bad), bad).toThrow(RangeError);
  });
  it("throws for a stored event that is not a body of v1: an extra key, a wrong state, a missing key, a bad id", () => {
    const good = approval(uuidv7());
    const bad: Record<string, unknown>[] = [
      { ...good, payload: "text" },
      { ...good, state: "AUTHORIZED" },
      { ...good, action_type: undefined },
      { ...good, id: `execution:${uuidv7()}` },
      { ...stored("action.execution"), email: "a@b.example" },
      { ...stored("webhook.ping"), action_id: uuidv7() },
    ];
    for (const ev of bad) expect(() => webhookBodyText(ev, ORIGIN)).toThrow(RangeError);
  });
});

describe("deliver with an app origin (AC-B2)", () => {
  it("sends the contract body, signed over exactly that text, with the receipt address of the action", async () => {
    const action = uuidv7();
    const claim = await queued("a", approval(action));
    const out = await deliver(db, kek, claim, send, t0, ORIGIN);
    expect(out).toBe("delivered");
    expect(sent).toHaveLength(1);
    const body = JSON.parse(sent[0]?.body ?? "") as Record<string, unknown>;
    expect(body).toMatchObject({
      type: "action.approval_requested",
      receipt_url: `${ORIGIN}/actions/${action}/receipt`,
    });
    expect(WebhookBody.safeParse(body).success).toBe(true);
    expect(sent[0]?.headers["webhook-id"]).toBe(`approval:${action}`);
    // The signature is over the text that was sent, not over the stored event.
    expect(verifyWebhook(sent[0]?.headers ?? {}, sent[0]?.body ?? "", [claim.secret], t0).ok).toBe(
      true,
    );
  });
  it("closes retry and sends nothing when the origin is not set (null), is not an https address, or the stored event is not a body of v1", async () => {
    for (const [name, origin, ev] of [
      ["unset", null, approval(uuidv7())],
      ["http", "http://app.example.com", approval(uuidv7())],
      ["userinfo", "https://u:p@app.example.com", approval(uuidv7())],
      ["extra", ORIGIN, { ...approval(uuidv7()), note: "text" }],
    ] as const) {
      const claim = await queued(name, ev);
      expect(await deliver(db, kek, claim, send, t0, origin)).toBe("retry");
    }
    expect(sent).toEqual([]);
    const rows = await db.select().from(outboxDeliveries);
    expect(rows.filter((r) => r.status === "retry")).toHaveLength(4);
  });
  it("a kill switch or a ping goes out without an origin (null) and without an address", async () => {
    const claim = await queued("k", stored("kill_switch.changed"));
    expect(await deliver(db, kek, claim, send, t0, null)).toBe("delivered");
    expect(sent[0]?.body).not.toContain("receipt_url");
  });
  it("with no origin argument the stored event goes out as it is (the signing tests)", async () => {
    const claim = await queued("legacy", {
      id: uuidv7(),
      type: "com.example.thing",
      data: { n: 1 },
    });
    expect(await deliver(db, kek, claim, send, t0)).toBe("delivered");
    expect(JSON.parse(sent[0]?.body ?? "")).toMatchObject({ type: "com.example.thing" });
  });
  it("two orgs: the body of each carries its own action id only", async () => {
    const [a, b] = [uuidv7(), uuidv7()];
    const [ca, cb] = [await queued("o1", approval(a)), await queued("o2", approval(b))];
    await deliver(db, kek, ca, send, t0, ORIGIN);
    await deliver(db, kek, cb, send, t0, ORIGIN);
    expect(sent[0]?.body).toContain(a);
    expect(sent[0]?.body).not.toContain(b);
    expect(sent[1]?.body).toContain(b);
    expect(sent[1]?.body).not.toContain(a);
  });
});
