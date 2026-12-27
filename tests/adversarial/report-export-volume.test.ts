import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import {
  csrfToken,
  newSessionSecret,
  sealSession,
  SESSION_COOKIE,
} from "../../apps/api/src/auth/session-cookie.js";
import { createApp } from "../../apps/api/src/index.js";
import { dbReportExportStore } from "../../apps/api/src/db-report-export-store.js";
import type { ExportRow } from "../../apps/api/src/routes/report-export.js";
import { PEPPER, setupActions, T0 } from "../../apps/api/test/actions-harness.js";
import { delegatedTenant } from "../../packages/db/test/delegated-fixtures.js";
import { describePg, freshPostgres } from "../../packages/db/test/pg.js";

it("returns a complete 10,000-row UTF-8 export for the session organization (ADR-027 §2.7)", async () => {
  const fixture = await setupActions();
  const sessionKey = "test-only-not-a-secret".repeat(2);
  try {
    const [person, user, session] = [randomUUID(), randomUUID(), randomUUID()];
    const { secret, secretHash } = newSessionSecret();
    await fixture.client.query(
      "insert into people (id, email) values ($1, 'csv-fixture@example.test')",
      [person],
    );
    await fixture.client.query(
      `insert into users (id, org_id, display_name, person_id, role)
       values ($1, $2, 'CSV fixture', $3, 'admin')`,
      [user, fixture.A.org, person],
    );
    await fixture.client.query(
      `insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
       values ($1, $2, $3, $4, $5, $6, clock_timestamp(), clock_timestamp() + interval '1 hour')`,
      [session, fixture.A.org, user, person, secretHash, "0".repeat(64)],
    );

    const rows: ExportRow[] = Array.from({ length: 10_000 }, (_, i) => ({
      actionId: randomUUID(),
      createdAt: new Date("2027-02-14T09:30:15.123Z"),
      type: "cms.update_post",
      target: "blog.example.test",
      agentName: i === 9_999 ? "Fixture, caf\u00e9 \u{1f4dd}" : `fixture-${i}`,
      policyDecision: "ALLOW",
      approval: null,
      outcome: "SUCCEEDED",
      evidenceLevel: "verified",
      verification: "VERIFIED",
      settledByCustomer: false,
      cost: { state: "pending" },
      policyVersion: 3,
      matchedRules: [],
    }));
    const events: unknown[] = [];
    const app = createApp({
      db: fixture.db,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: sessionKey },
      now: () => T0,
      reportExport: {
        read: (org) => {
          expect(org).toBe(fixture.A.org);
          return Promise.resolve({ rowCount: rows.length, rows, more: false });
        },
        record: (event) => {
          events.push(event);
          return Promise.resolve();
        },
      },
    });
    const response = await app.request("/v1/report/export?month=2027-02", {
      headers: {
        Cookie: `${SESSION_COOKIE}=${sealSession(sessionKey, session, secret)}`,
        "X-CSRF-Token": csrfToken(sessionKey, session),
      },
    });
    expect(response.status).toBe(200);
    expect(events).toEqual([
      { orgId: fixture.A.org, userId: user, month: "2027-02", rows: 10_000 },
    ]);
    const bytes = new Uint8Array(await response.arrayBuffer());
    expect(Array.from(bytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
    const lines = new TextDecoder("utf-8", { fatal: true }).decode(bytes).trimEnd().split("\r\n");
    expect(lines).toHaveLength(10_001);
    expect(lines.at(-1)).toContain('"Fixture, caf\u00e9 \u{1f4dd}"');
  } finally {
    await fixture.client.close();
  }
}, 30_000);

describePg("audit export row limits through PostgreSQL (ADR-027 §2.7)", () => {
  it("reads the newest 10,000 rows and the count from one tenant snapshot", async () => {
    const pg = await freshPostgres();
    try {
      const a = await delegatedTenant(pg, "ExportVolumeA", 1_000_000n);
      const b = await delegatedTenant(pg, "ExportVolumeB", 1_000_000n);
      const now = new Date();
      const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
      const to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
      const month = from.toISOString().slice(0, 7);
      const volume = 10_000;
      const fixture = await pg.adminPool.query<{ id: string }>(
        `with inserted as (
           insert into actions (id, org_id, type, agent_id, api_key_id, idempotency_key,
             fingerprint, target_kind, execution_mode, snapshot_schema, snapshot_hash,
             expires_at, created_at)
           select gen_random_uuid(), $1, 'http.request', $2, $3, 'audit-volume-' || n,
             repeat('a', 64), 'generic', 'delegated', 'levyrail.action.v1', repeat('b', 64),
             $4::timestamptz + interval '1 day',
             $4::timestamptz + n * interval '1 millisecond'
           from generate_series(0, $5::integer) n
           returning id, created_at
         ) select id from inserted order by created_at desc limit 1`,
        [a.org, a.agent, a.keys[0], from, volume],
      );
      const foreign = await pg.adminPool.query<{ id: string }>(
        `insert into actions (id, org_id, type, agent_id, api_key_id, idempotency_key,
           fingerprint, target_kind, execution_mode, snapshot_schema, snapshot_hash,
           expires_at, created_at)
         values (gen_random_uuid(), $1, 'http.request', $2, $3, 'audit-volume-foreign',
           repeat('a', 64), 'generic', 'delegated', 'levyrail.action.v1', repeat('b', 64),
           $4::timestamptz + interval '1 day', $4::timestamptz + interval '1 hour')
         returning id`,
        [b.org, b.agent, b.keys[0], from],
      );
      const store = dbReportExportStore(pg.app);
      const { rowCount, rows, more } = await store.read(a.org, { from, to }, volume);
      expect({ rowCount, more }).toEqual({ rowCount: volume + 1, more: true });
      expect(rows).toHaveLength(volume);
      expect(rows[0]?.actionId).toBe(fixture.rows[0]?.id);
      expect(rows.at(-1)?.createdAt.getTime()).toBe(from.getTime() + 1);
      expect(new Set(rows.map((row) => row.actionId)).size).toBe(volume);
      expect(rows.some((row) => row.actionId === foreign.rows[0]?.id)).toBe(false);

      const [person, user, session] = [randomUUID(), randomUUID(), randomUUID()];
      const sessionKey = "test-only-not-a-secret".repeat(2);
      const { secret, secretHash } = newSessionSecret();
      await pg.adminPool.query(
        "insert into people (id, email) values ($1, 'csv-volume@example.test')",
        [person],
      );
      await pg.adminPool.query(
        `insert into users (id, org_id, display_name, person_id, role)
         values ($1, $2, 'CSV volume fixture', $3, 'admin')`,
        [user, a.org, person],
      );
      await pg.adminPool.query(
        `insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
         values ($1, $2, $3, $4, $5, $6, clock_timestamp(), clock_timestamp() + interval '1 hour')`,
        [session, a.org, user, person, secretHash, "0".repeat(64)],
      );
      const app = createApp({
        db: pg.app,
        apiKey: { pepper: PEPPER },
        session: { sessionSecret: sessionKey },
        now: () => now,
        reportExport: store,
      });
      const response = await app.request(`/v1/report/export?month=${month}`, {
        headers: {
          Cookie: `${SESSION_COOKIE}=${sealSession(sessionKey, session, secret)}`,
          "X-CSRF-Token": csrfToken(sessionKey, session),
        },
      });
      expect(response.status).toBe(200);
      const audit = await pg.adminPool.query(
        "select org_id, user_id, month, rows from report_export_events",
      );
      expect(audit.rows).toEqual([{ org_id: a.org, user_id: user, month, rows: volume + 1 }]);
      const csv = await response.text();
      expect(csv.trimEnd().split("\r\n")).toHaveLength(volume + 2);
      expect(csv).not.toContain(foreign.rows[0]?.id);
    } finally {
      await pg.close();
    }
  }, 60_000);
});
