// REAL POSTGRES: after a pass, the worker asks the database to switch off an endpoint that failed
// 50 deliveries in a row (ADR-028 §2.5, AC-D6). Two orgs, each with its own endpoint and 49 closed
// failures; the 50th delivery of one ends `failed` (400), the other's is delivered (204).
import { randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  type SendWebhook,
  enqueueEvent,
  kekFromBytes,
  registerWebhookEndpoint,
  stopFailingEndpoint,
  uuidv7,
  withOrg,
} from "@levyrail/db";
import { createOrg, createUser } from "../../../packages/db/test/fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import { sendWebhooks } from "../src/index.js";

const kek = kekFromBytes(randomBytes(32));

describePg("the worker switches off a failing endpoint (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const eps = { A: "", B: "" };
  const orgs = { A: "", B: "" };

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      const id = await createOrg(pgx.admin, k);
      orgs[k] = id;
      const user = await createUser(pgx.admin, id);
      const ep = await withOrg(app, id, async (tx) => {
        const e = await registerWebhookEndpoint(
          tx,
          kek,
          id,
          `https://${k.toLowerCase()}.example/h`,
          ["*"],
          user,
        );
        // 49 events whose delivery is already closed `failed`, then one event still to send.
        for (let i = 0; i < 49; i++)
          await enqueueEvent(
            tx,
            id,
            { id: uuidv7(), type: "com.levyrail.payment.settled", data: { n: i } },
            new Date(Date.now() - 120_000),
          );
        return e;
      });
      eps[k] = ep.id;
      await pgx.admin.execute(
        sql`insert into outbox_deliveries (id, org_id, outbox_event_id, endpoint_id, seq, attempt, status,
                                           error, recorded_at)
            select gen_random_uuid(), e.org_id, e.id, ${ep.id}::uuid, 2, 1, 'failed', 'http',
                   now() + (row_number() over (order by e.id)) * interval '1 millisecond' + interval '1 second'
              from outbox_events e where e.org_id = ${id}::uuid`,
      );
      await withOrg(app, id, (tx) =>
        enqueueEvent(
          tx,
          id,
          { id: uuidv7(), type: "com.levyrail.payment.settled", data: { n: 99 } },
          new Date(Date.now() - 60_000),
        ),
      );
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  const active = async (ep: string) =>
    (
      await queryRows<{ active: boolean }>(
        pgx.admin,
        sql`select active from webhook_endpoints where id = ${ep}::uuid`,
      )
    )[0]?.active;

  it("a throwing stop never fails the pass, and asks again next time", async () => {
    expect(await active(eps.A)).toBe(true);
    const send: SendWebhook = (req) =>
      Promise.resolve({
        kind: "response",
        status: req.url.includes("//a.") ? 400 : 204,
        retryAfter: null,
      });
    const calls: string[] = [];
    const report = await sendWebhooks({
      db: pgx.worker,
      kek,
      send,
      stop: (_db, endpointId) => {
        calls.push(endpointId);
        return Promise.reject(new Error("db down"));
      },
    });
    expect(report).toMatchObject({ delivered: 1, failed: 1, unknown: 0, unrecorded: 0 });
    // Only the endpoint that had a failed closing is asked about; nothing was switched off.
    expect(calls).toEqual([eps.A]);
    expect(await active(eps.A)).toBe(true);
    expect(await active(eps.B)).toBe(true);
  });

  it("asks once per failing endpoint, and the database switches off the one with 50 in a row, not the other org's", async () => {
    // One more event for each org: A's receiver fails it again (400), B's answers 204.
    for (const k of ["A", "B"] as const)
      await withOrg(app, orgs[k], (tx) =>
        enqueueEvent(
          tx,
          orgs[k],
          { id: uuidv7(), type: "com.levyrail.payment.settled", data: { n: 100 } },
          new Date(Date.now() - 30_000),
        ),
      );
    const asked: string[] = [];
    const report = await sendWebhooks({
      db: pgx.worker,
      kek,
      send: (req) =>
        Promise.resolve({
          kind: "response",
          status: req.url.includes("//a.") ? 400 : 204,
          retryAfter: null,
        }),
      stop: async (db, endpointId) => {
        asked.push(endpointId);
        return stopFailingEndpoint(db, endpointId);
      },
    });
    expect(report).toMatchObject({ delivered: 1, failed: 1, unrecorded: 0 });
    expect(asked).toEqual([eps.A]);
    expect(await active(eps.A)).toBe(false);
    expect(await active(eps.B)).toBe(true);
    expect(
      await queryRows<{ kind: string }>(
        pgx.admin,
        sql`select kind from webhook_endpoint_events where endpoint_id = ${eps.A}::uuid and kind = 'auto_deactivated'`,
      ),
    ).toHaveLength(1);
  });
});
