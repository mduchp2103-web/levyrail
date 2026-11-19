import { randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { inboxEvents, inboxProcessing, kekFromBytes, readPii } from "@levyrail/db";
import { genericJsonConnector as json } from "../src/index.js";
import { type TestDb, batch, freshDb, sale } from "./helpers.js";

let t: TestDb;
let org: string;
beforeEach(async () => {
  t = await freshDb();
  org = await t.createOrg("A");
});

describe("inbox before processing", () => {
  it("writes an inbox row and one processing row per event", async () => {
    const rs = await t.ingestAs(org, json, batch(sale("order-1"), sale("order-2")));
    expect(rs.map((r) => r.status)).toEqual(["created", "created"]);
    expect(await t.db.select().from(inboxEvents)).toHaveLength(2);
    const p = await t.db.select().from(inboxProcessing);
    expect(p.map((r) => [r.attempt, r.result])).toEqual([
      [1, "created"],
      [1, "created"],
    ]);
  });

  it("sending the same batch again is a duplicate and is not processed a second time", async () => {
    const input = batch(sale("order-1"));
    await t.ingestAs(org, json, input);
    const again = await t.ingestAs(org, json, input);
    expect(again.map((r) => r.status)).toEqual(["duplicate"]);
    expect(await t.db.select().from(inboxEvents)).toHaveLength(1);
    expect(await t.db.select().from(inboxProcessing)).toHaveLength(1);
  });

  it("an invalid event may be sent again and is processed again", async () => {
    const refund = batch(sale("refund-1", { kind: "refund", refund_of: "order-9" }));
    const first = await t.ingestAs(org, json, refund);
    expect(first[0]?.status).toBe("invalid");
    await t.ingestAs(org, json, batch(sale("order-9")));
    const second = await t.ingestAs(org, json, refund);
    expect(second[0]?.status).toBe("created");
    const rows = await t.db.select().from(inboxProcessing);
    expect(rows.filter((r) => r.result === "invalid" && r.attempt === 1)).toHaveLength(1);
    expect(rows.filter((r) => r.result === "created" && r.attempt === 2)).toHaveLength(1);
  });

  it("with a KEK the raw payload goes to the encrypted vault once", async () => {
    const kek = kekFromBytes(randomBytes(32));
    const input = batch(sale("order-1"));
    await t.ingestAs(org, json, input, { kek });
    await t.ingestAs(org, json, input, { kek });
    const [row] = await t.db.select().from(inboxEvents);
    expect(row?.payloadPiiId).not.toBeNull();
    const text = await readPii(t.db, kek, org, row?.payloadPiiId ?? "");
    expect(JSON.parse(text)).toMatchObject({ external_ref: "order-1" });
  });
});
