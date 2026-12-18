import { randomBytes } from "node:crypto";
import { kekFromBytes, outboxDeliveries, registerWebhookEndpoint, withOrg } from "@levyrail/db";
import { expect, it } from "vitest";
import { action, authorize, tenant, workflow } from "../../packages/db/test/action-fixtures.js";
import { createOrg, createUser } from "../../packages/db/test/fixtures.js";
import { describePg, freshPostgres } from "../../packages/db/test/pg.js";
import { personSession } from "./person-session-fixture.js";

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describePg("webhook ledger transaction and erasure (ADR-028)", () => {
  it("writes the authorization event and pending delivery together, then rolls both back", async () => {
    const pg = await freshPostgres();
    try {
      const t = await tenant(pg.admin, "Webhook transaction");
      const owner = await createUser(pg.admin, t.org);
      await withOrg(pg.app, t.org, (tx) =>
        registerWebhookEndpoint(
          tx,
          kekFromBytes(randomBytes(32)),
          t.org,
          "https://receiver.example/hook",
          ["action.authorization"],
          owner,
        ),
      );
      const flow = await workflow(pg.admin, t, "rollback-flow");
      const proposed = await action(pg.admin, t, flow, "rollback-action");
      const abort = new Error("Intentional fixture rollback");
      await expect(
        withOrg(pg.app, t.org, async (tx) => {
          await authorize(tx, t, proposed);
          const observed = await tx
            .select({ status: outboxDeliveries.status })
            .from(outboxDeliveries);
          expect(observed).toEqual([{ status: "pending" }]);
          throw abort;
        }),
      ).rejects.toThrow(abort);
      const counts = await pg.adminPool.query(
        `select
          (select count(*)::int from outbox_events where org_id = $1) as events,
          (select count(*)::int from outbox_deliveries where org_id = $1) as deliveries,
          (select authorization_status from actions where id = $2) as authorization`,
        [t.org, proposed.id],
      );
      expect(counts.rows).toEqual([{ events: 0, deliveries: 0, authorization: "PENDING" }]);
    } finally {
      await pg.close();
    }
  });

  it("finishes overlapping webhook creation and account erasure through separate connections", async () => {
    const pg = await freshPostgres();
    try {
      const account = await createOrg(pg.admin, "Erase account", "platform");
      const t = await tenant(
        pg.admin,
        "Erase child",
        2,
        await createOrg(pg.admin, "Erase child", "seller", account),
      );
      const person = await personSession(pg, t.org);
      const membership = await pg.adminPool.query<{ id: string }>(
        "select id from users where org_id = $1 and person_id = $2",
        [t.org, person.personId],
      );
      const owner = membership.rows[0]?.id;
      if (owner === undefined) throw new Error("Missing fixture owner");
      await withOrg(pg.app, t.org, (tx) =>
        registerWebhookEndpoint(
          tx,
          kekFromBytes(randomBytes(32)),
          t.org,
          "https://receiver.example/hook",
          ["action.authorization"],
          owner,
        ),
      );
      const flow = await workflow(pg.admin, t, "erasure-flow");
      const proposed = await action(pg.admin, t, flow, "erasure-action");
      const written = signal();
      const commit = signal();
      const writer = withOrg(pg.app, t.org, async (tx) => {
        await authorize(tx, t, proposed);
        written.resolve();
        await commit.promise;
      });
      const eraser = await pg.adminPool.connect();
      try {
        await Promise.race([written.promise, writer]);
        await eraser.query("set statement_timeout = '10s'");
        const backend = await eraser.query<{ pid: number }>("select pg_backend_pid() as pid");
        const pid = backend.rows[0]?.pid;
        const erased = (async () => {
          await eraser.query("select lock_account($1, 'fixture operator', 'fixture erasure')", [
            account,
          ]);
          return eraser.query(
            "select class from erase_account($1, 'fixture operator', 'fixture erasure', false)",
            [person.personId],
          );
        })();
        try {
          // The action's transaction stays open while a separate PostgreSQL session starts erasure.
          await Promise.race([
            erased,
            expect
              .poll(
                async () =>
                  (
                    await pg.adminPool.query<{ waiting: boolean }>(
                      "select wait_event_type = 'Lock' as waiting from pg_stat_activity where pid = $1",
                      [pid],
                    )
                  ).rows[0]?.waiting,
                { timeout: 5000 },
              )
              .toBe(true),
          ]);
        } finally {
          commit.resolve();
          await Promise.all([writer, erased]);
        }
      } finally {
        commit.resolve();
        eraser.release();
      }
      const result = await pg.adminPool.query(
        "select deleted_at is not null as erased from people where id = $1",
        [person.personId],
      );
      expect(result.rows).toEqual([{ erased: true }]);
    } finally {
      await pg.close();
    }
  });

  it.todo(
    "records kill_switch.changed through the same transaction if the trigger approach is approved",
  );
  it.todo(
    "has the worker record kill_switch.changed after the switch takes effect if the deferred approach is approved",
  );
});
