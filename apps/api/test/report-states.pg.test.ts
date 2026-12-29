// REAL POSTGRES, F8-1 and F8-2 (ADR-027 §7, A2; docs/api-spec-v1.md §4.12 and §4.12b): the report
// route and the audit export say when Levyrail's own read did not match and when an approval lost
// its validity, and count both apart. Two tenants (A, B), each with its own site, agent, user and
// session; each answer holds its own org's rows only.
import { randomUUID } from "node:crypto";
import { MonthlyReport } from "@levyrail/contracts/api";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type DelegatedTenant,
  delegatedTenant,
  reportDelegated,
  startDelegated,
} from "../../../packages/db/test/delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import {
  SESSION_COOKIE,
  csrfToken,
  newSessionSecret,
  sealSession,
} from "../src/auth/session-cookie.js";
import { dbReportExportStore } from "../src/db-report-export-store.js";
import { EXPORT_COLUMNS } from "../src/routes/report-export.js";
import { createApp } from "../src/index.js";

const SECRET = "s".repeat(40);
const THIS = new Date().toISOString().slice(0, 7);

interface Person {
  cookie: string;
  csrf: string;
}
interface Case {
  readonly name: string;
  readonly policy: "ALLOW" | "REQUIRE_APPROVAL";
  readonly auth: "AUTHORIZED" | "INVALIDATED" | "EXPIRED";
  /** Set for a succeeded action: the state of the independent read. */
  readonly verification?: "VERIFIED" | "FAILED";
  readonly approval: "approved" | "invalidated" | "expired" | null;
}

const CASES: readonly Case[] = [
  { name: "read failed", policy: "REQUIRE_APPROVAL", auth: "AUTHORIZED", verification: "FAILED", approval: "approved" },
  { name: "read matched", policy: "REQUIRE_APPROVAL", auth: "AUTHORIZED", verification: "VERIFIED", approval: "approved" },
  { name: "approved, then invalidated", policy: "REQUIRE_APPROVAL", auth: "INVALIDATED", approval: "invalidated" },
  { name: "approved, offer expired", policy: "REQUIRE_APPROVAL", auth: "EXPIRED", approval: "expired" },
  { name: "allowed, expired before dispatch", policy: "ALLOW", auth: "EXPIRED", approval: null },
]; // prettier-ignore

describePg("report route and export: approval and verification states (ADR-027 §7)", () => {
  let pgx: FreshPostgres;
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = createApp({
      db: pgx.app,
      session: { sessionSecret: SECRET },
      reportExport: dbReportExportStore(pgx.app),
      logger: { error: () => undefined },
    });
  });
  afterAll(async () => {
    await pgx.close();
  });

  const signIn = async (t: DelegatedTenant): Promise<Person> => {
    const [user, personId, id] = [randomUUID(), randomUUID(), randomUUID()];
    const { secret, secretHash } = newSessionSecret();
    await pgx.admin.execute(
      sql`insert into people (id, email) values (${personId}::uuid, ${`rs-${id.slice(0, 8)}@example.com`})`,
    );
    await pgx.admin.execute(
      sql`insert into users (id, org_id, display_name, person_id, role) values (${user}::uuid, ${t.org}::uuid, 'ann', ${personId}::uuid, 'admin')`,
    );
    await pgx.admin.execute(sql`
      insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
      select ${id}::uuid, ${t.org}::uuid, ${user}::uuid, ${personId}::uuid, ${secretHash}, ${"0".repeat(64)},
             x.c, x.c + interval '8 hours' from (select clock_timestamp() as c) x`);
    return {
      cookie: `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}`,
      csrf: csrfToken(SECRET, id),
    };
  };
  /** The owner sets a later state as the product would leave it (triggers off), not as a route. */
  const owner = (q: ReturnType<typeof sql>) =>
    pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(q);
    });
  const made = async (t: DelegatedTenant, c: Case) => {
    const succeeded = c.verification !== undefined;
    const s = await startDelegated(pgx.app, t, t.keys[0], {
      token: succeeded,
      plan: ["http_check"],
    });
    if (succeeded) await reportDelegated(pgx.app, s, "succeeded");
    await owner(sql`update actions set policy_decision = ${c.policy},
                      policy_version = ${c.policy === "REQUIRE_APPROVAL" ? null : 1},
                      authorization_status = ${c.auth},
                      verification_status = ${c.verification ?? "NOT_CHECKED"}
                    where id = ${s.action}::uuid`);
    if (c.policy === "ALLOW")
      await owner(sql`delete from approvals where action_id = ${s.action}::uuid`);
    return s.action;
  };
  const get = (p: Person, path: string) =>
    app.request(path, { headers: { Cookie: p.cookie, "X-CSRF-Token": p.csrf } });
  const line = (l: string) => l.slice(1, -1).split('","');

  it("the report rows and totals, and the CSV columns and cells, in each tenant", async () => {
    const a = await delegatedTenant(pgx, "RsRouteA", 1_000_000n);
    const b = await delegatedTenant(pgx, "RsRouteB", 1_000_000n);
    const mine = new Map<DelegatedTenant, Map<string, Case>>();
    for (const t of [a, b]) {
      const m = new Map<string, Case>();
      for (const c of CASES) m.set(await made(t, c), c);
      mine.set(t, m);
    }
    for (const t of [a, b]) {
      const p = await signIn(t);
      const cases = mine.get(t) ?? new Map<string, Case>();
      const r = await get(p, `/v1/report?month=${THIS}`);
      expect(r.status).toBe(200);
      const report = MonthlyReport.parse(await r.json());
      expect(report.rows.map((x) => x.action_id).sort()).toEqual([...cases.keys()].sort());
      for (const row of report.rows) {
        const c = cases.get(row.action_id);
        expect({ name: c?.name, approval: row.approval, verification: row.verification }).toEqual({
          name: c?.name,
          approval: c?.approval,
          verification: c?.verification ?? "NOT_CHECKED",
        });
      }
      // F8-1: a success whose read failed is a success AND a failed read, never one word.
      expect(report.totals).toMatchObject({
        succeeded: 2,
        verification_failed: 1,
        invalidated: 1,
        expired: 1,
        approved_by_person: 2,
        in_progress: 0, // an invalidated or expired action is not also counted as in progress
      });

      const e = await get(p, `/v1/report/export?month=${THIS}`);
      expect(e.status).toBe(200);
      const lines = (await e.text()).replace(/^\uFEFF/, "").split("\r\n");
      const header = line(lines[0] ?? "");
      expect(header).toEqual([...EXPORT_COLUMNS]);
      expect(header.indexOf("verification")).toBe(header.indexOf("evidence_level") + 1);
      expect(lines.length - 1).toBe(CASES.length);
      for (const l of lines.slice(1)) {
        const cells = line(l);
        const c = cases.get(cells[header.indexOf("action_id")] ?? "");
        expect({
          name: c?.name,
          cell: cells[header.indexOf("verification")],
          approval: cells[header.indexOf("approval")],
        }).toEqual({
          name: c?.name,
          cell: c?.verification ?? "NOT_CHECKED",
          approval: c?.approval ?? "",
        });
      }
      // The other tenant's actions are in neither answer (hard rule 2).
      const other = mine.get(t === a ? b : a) ?? new Map<string, Case>();
      for (const id of other.keys())
        expect(JSON.stringify(report) + lines.join("\n")).not.toContain(id);
    }
  });
});
