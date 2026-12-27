// ADR-027 §2.7 and §2.8, api-spec §4.12b (AC-X1 to AC-X6 and AC-X8 on the route side): `GET
// /v1/report/export`. PGlite with all migrations for the real session, key and rate-limit checks; the
// store is a recording stand-in until C1's windowed read and `record_report_export` land. Two orgs (A,
// B): the org and the user come from the session only (hard rule 2).
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  SESSION_COOKIE,
  csrfToken,
  newSessionSecret,
  sealSession,
} from "../src/auth/session-cookie.js";
import { createApp } from "../src/index.js";
import {
  EXPORT_COLUMNS,
  type ExportRead,
  type ExportRow,
  type ExportStore,
} from "../src/routes/report-export.js";
import { PEPPER, T0, setupActions } from "./actions-harness.js";

const SECRET = "s".repeat(40);
const PATH = "/v1/report/export";
const BOM = "\uFEFF";

const row = (over: Partial<ExportRow> = {}): ExportRow => ({
  actionId: randomUUID(),
  createdAt: new Date("2027-02-14T09:30:15.123Z"),
  type: "cms.update_post",
  target: "blog.example.com",
  agentName: "writer",
  policyDecision: "ALLOW",
  approval: null,
  outcome: "SUCCEEDED",
  evidenceLevel: "verified",
  verification: "VERIFIED",
  settledByCustomer: false,
  cost: { state: "pending" },
  policyVersion: 3,
  matchedRules: ["allow-blog", "daily-cap"],
  ...over,
});

/** Recording stand-in: what was read for which org, and what was recorded when. */
class FakeStore implements ExportStore {
  rows = new Map<string, ExportRow[]>();
  reads: { orgId: string; from: Date; to: Date; limit: number }[] = [];
  records: { orgId: string; userId: string; month: string; rows: number }[] = [];
  failRecord = false;
  override: ExportRead | null = null;
  read(orgId: string, w: { from: Date; to: Date }, limit: number): Promise<ExportRead> {
    this.reads.push({ orgId, from: w.from, to: w.to, limit });
    if (this.override !== null) return Promise.resolve(this.override);
    const all = this.rows.get(orgId) ?? [];
    return Promise.resolve({
      rowCount: all.length,
      rows: all.slice(0, limit),
      more: all.length > limit,
    });
  }
  record(input: { orgId: string; userId: string; month: string; rows: number }): Promise<void> {
    if (this.failRecord) return Promise.reject(new Error("insert failed"));
    this.records.push(input);
    return Promise.resolve();
  }
}

let t: Awaited<ReturnType<typeof setupActions>>;
let store: FakeStore;
let app: ReturnType<typeof createApp>;
let clock = T0;
beforeEach(async () => {
  clock = T0;
  t = await setupActions();
  store = new FakeStore();
  app = createApp({
    db: t.db,
    apiKey: { pepper: PEPPER },
    session: { sessionSecret: SECRET },
    now: () => clock,
    reportExport: store,
    logger: { error: () => undefined },
  });
});
afterEach(async () => {
  await t.client.close();
});

interface Person {
  cookie: string;
  csrf: string;
  userId: string;
  orgId: string;
}
type Role = "viewer" | "approver" | "admin" | "owner";
/** A session of a new person of `org` with `role`, as the verify route leaves it. */
async function signIn(org: string, name: string, role: Role = "admin"): Promise<Person> {
  const [person, user, id] = [randomUUID(), randomUUID(), randomUUID()];
  const { secret, secretHash } = newSessionSecret();
  await t.db.execute(
    sql`insert into people (id, email) values (${person}::uuid, ${`${name}@example.com`})`,
  );
  await t.db.execute(
    sql`insert into users (id, org_id, display_name, person_id, role) values (${user}::uuid, ${org}::uuid, ${name}, ${person}::uuid, ${role})`,
  );
  await t.db.execute(sql`
    insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
    select ${id}::uuid, ${org}::uuid, ${user}::uuid, ${person}::uuid, ${secretHash}, ${"0".repeat(64)},
           x.c, x.c + interval '8 hours' from (select clock_timestamp() as c) x`);
  return {
    cookie: `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}`,
    csrf: csrfToken(SECRET, id),
    userId: user,
    orgId: org,
  };
}

const get = (p: Person, query = "?month=2027-02", csrf = true) =>
  app.request(`${PATH}${query}`, {
    method: "GET",
    headers: { Cookie: p.cookie, ...(csrf ? { "X-CSRF-Token": p.csrf } : {}) },
  });
const body = async (r: Response) => (await r.text()).replace(BOM, "");
const problem = async (r: Response) =>
  (await r.json()) as { code: string; rows?: number; required_role?: string };
const untouched = () => {
  expect(store.reads).toEqual([]);
  expect(store.records).toEqual([]);
};

describe("who may call it (AC-X2; the ADR-017 §2.2 drift test AC-X11 comes with its own PR)", () => {
  it("nobody without a session, and a key is never enough", async () => {
    expect((await app.request(`${PATH}?month=2027-02`)).status).toBe(401);
    const agent = await t.agentKey(t.A);
    const human = await t.humanKey(t.A);
    for (const [key, expected] of [
      [agent, "wrong_principal_kind"],
      [human, "session_required"],
    ] as const) {
      const r = await app.request(`${PATH}?month=2027-02`, {
        headers: { Authorization: `Bearer ${key}` },
      });
      expect([r.status, (await problem(r)).code]).toEqual([403, expected]);
    }
    untouched();
  });

  it("a missing or wrong CSRF token is 403 csrf_failed before anything is read, counted or recorded", async () => {
    const p = await signIn(t.A.org, "alice");
    for (const csrf of [undefined, "x".repeat(20)]) {
      const r = await app.request(`${PATH}?month=2027-02`, {
        headers: { Cookie: p.cookie, ...(csrf === undefined ? {} : { "X-CSRF-Token": csrf }) },
      });
      expect([r.status, (await problem(r)).code]).toEqual([403, "csrf_failed"]);
    }
    untouched();
    // ten refusals did not use the hourly count: ten exports still pass afterwards
    for (let i = 0; i < 10; i++) {
      const r = await app.request(`${PATH}?month=2027-02`, { headers: { Cookie: p.cookie } });
      expect(r.status).toBe(403);
    }
    for (let i = 0; i < 10; i++) expect((await get(p)).status).toBe(200);
  });

  it("a viewer and an approver are 403 insufficient_role, naming admin; admin and owner may", async () => {
    for (const role of ["viewer", "approver"] as const) {
      const p = await signIn(t.A.org, role, role);
      const r = await get(p);
      expect(r.status).toBe(403);
      expect(await problem(r)).toMatchObject({ code: "insufficient_role", required_role: "admin" });
    }
    untouched();
    for (const role of ["admin", "owner"] as const)
      expect((await get(await signIn(t.A.org, `ok-${role}`, role))).status).toBe(200);
  });

  it("the role is checked before the query and before the hourly count", async () => {
    const viewer = await signIn(t.A.org, "vera", "viewer");
    const bad = await get(viewer, "?month=nope&x=1");
    expect((await problem(bad)).code).toBe("insufficient_role");
    for (let i = 0; i < 12; i++) await get(viewer);
    const admin = await signIn(t.A.org, "adam", "admin");
    expect((await get(admin)).status).toBe(200);
  });
});

describe("the query is closed, a month with no action (AC-X8)", () => {
  it.each([
    ["no month", ""],
    ["an empty month", "?month="],
    ["a month out of range", "?month=2027-13"],
    ["a day", "?month=2027-02-01"],
    ["two months", "?month=2027-02&month=2027-03"],
    ["another parameter", "?month=2027-02&client=other"],
    ["only another parameter", "?client=other"],
  ])("%s is 400 validation_failed, nothing read or recorded", async (_name, query) => {
    const r = await get(await signIn(t.A.org, "alice"), query);
    expect([r.status, (await problem(r)).code]).toEqual([400, "validation_failed"]);
    untouched();
  });

  it("a month without an action gives the header row only", async () => {
    const r = await get(await signIn(t.A.org, "alice"));
    expect(r.status).toBe(200);
    expect(await body(r)).toBe(`${EXPORT_COLUMNS.join('","').replace(/^/, '"')}"`);
    expect(store.records).toHaveLength(1);
    expect(store.records[0]?.rows).toBe(0);
  });
});

describe("the file and its headers (AC-X6, AC-F1 to F6)", () => {
  it("answers with the headers of §2.7, a fixed file name and the BOM", async () => {
    store.rows.set(t.A.org, [row()]);
    const r = await get(await signIn(t.A.org, "alice"), "?month=2027-02");
    expect(r.status).toBe(200);
    expect(r.headers.get("Content-Type")).toBe("text/csv; charset=utf-8");
    expect(r.headers.get("Content-Disposition")).toBe(
      'attachment; filename="levyrail-actions-2027-02.csv"',
    );
    expect(r.headers.get("Cache-Control")).toBe("no-store");
    expect(r.headers.get("X-Content-Type-Options")).toBe("nosniff");
    // `Response.text()` drops a BOM, so the bytes are read.
    expect([...new Uint8Array(await r.arrayBuffer()).slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
  });

  it("reads the window of the month in UTC, from the session's org, and asks for one more than the cap", async () => {
    const p = await signIn(t.A.org, "alice");
    await get(p, "?month=2027-12");
    expect(store.reads).toEqual([
      {
        orgId: t.A.org,
        from: new Date("2027-12-01T00:00:00.000Z"),
        to: new Date("2028-01-01T00:00:00.000Z"),
        limit: 50_001,
      },
    ]);
  });

  it("reads the month it was asked for, also for a year below 100", async () => {
    const p = await signIn(t.A.org, "alice");
    await get(p, "?month=0099-12");
    expect(store.reads[0]?.from.toISOString()).toBe("0099-12-01T00:00:00.000Z");
    expect(store.reads[0]?.to.toISOString()).toBe("0100-01-01T00:00:00.000Z");
  });

  it("writes every column, money as the integer string, a pending cost as empty cells, never 0", async () => {
    store.rows.set(t.A.org, [
      row({
        cost: {
          state: "metered",
          amountMicros: 123456789012345678901n,
          selfReportedMicros: 5n,
          currency: "USD",
        },
      }),
      row({
        cost: { state: "pending" },
        target: null,
        matchedRules: [],
        policyVersion: null,
        approval: "approved",
        outcome: null,
      }),
      row({ cost: { state: "not_applicable" }, settledByCustomer: true }),
    ]);
    const lines = (await body(await get(await signIn(t.A.org, "alice")))).split("\r\n");
    expect(lines).toHaveLength(4);
    const c = (l: string | undefined) => (l ?? "").slice(1, -1).split('","');
    expect(c(lines[0])).toEqual([...EXPORT_COLUMNS]);
    const metered = c(lines[1]);
    expect(metered.slice(11)).toEqual([
      "metered",
      "123456789012345678901",
      "5",
      "USD",
      "3",
      "allow-blog daily-cap",
    ]);
    expect(metered[1]).toBe("2027-02-14T09:30:15.123Z");
    expect(metered[9]).toBe("VERIFIED");
    expect(metered[10]).toBe("false");
    const pending = c(lines[2]);
    expect(pending.slice(11)).toEqual(["pending", "", "", "", "", ""]);
    expect(pending[3]).toBe("");
    expect(pending[6]).toBe("approved");
    expect(pending[7]).toBe("");
    const na = c(lines[3]);
    expect(na.slice(11, 15)).toEqual(["not_applicable", "", "", ""]);
    expect(na[10]).toBe("true");
  });

  it("a self-reported part above the amount is a defect: a 500, nothing recorded", async () => {
    store.rows.set(t.A.org, [
      row({
        cost: { state: "metered", amountMicros: 5n, selfReportedMicros: 6n, currency: "USD" },
      }),
    ]);
    expect((await get(await signIn(t.A.org, "alice"))).status).toBe(500);
    expect(store.records).toEqual([]);
  });

  it("a cell that would run as a formula or hide text is made safe by the writer", async () => {
    store.rows.set(t.A.org, [row({ agentName: "=HYPERLINK(1)", target: "a\u202Eb\nc" })]);
    const out = await body(await get(await signIn(t.A.org, "alice")));
    expect(out).toContain('"\'=HYPERLINK(1)"');
    expect(out).toContain('"a\uFFFDb\uFFFDc"');
  });
});

describe("recorded before it is sent (AC-X4)", () => {
  it("one record per file, by the session's user and org, with the number of rows", async () => {
    store.rows.set(t.A.org, [row(), row(), row()]);
    const p = await signIn(t.A.org, "alice");
    await get(p, "?month=2027-02");
    expect(store.records).toEqual([
      { orgId: t.A.org, userId: p.userId, month: "2027-02", rows: 3 },
    ]);
  });

  it("nothing is sent while the record is still pending", async () => {
    store.rows.set(t.A.org, [row()]);
    let release: () => void = () => undefined;
    store.record = () =>
      new Promise<void>((resolve) => {
        release = resolve;
      });
    const pending = Promise.resolve(get(await signIn(t.A.org, "alice")));
    const state = await Promise.race([
      pending.then(() => "answered" as const),
      new Promise<"waiting">((done) => {
        setTimeout(() => {
          done("waiting");
        }, 300);
      }),
    ]);
    expect(state).toBe("waiting");
    release();
    expect((await pending).status).toBe(200);
  });

  it("if the record fails the answer is a 500 and no data leaves", async () => {
    store.rows.set(t.A.org, [row({ agentName: "SECRET-AGENT-NAME" })]);
    store.failRecord = true;
    const r = await get(await signIn(t.A.org, "alice"));
    expect(r.status).toBe(500);
    expect(r.headers.get("Content-Type")).not.toContain("csv");
    expect(await r.text()).not.toContain("SECRET-AGENT-NAME");
  });
});

describe("bounded (AC-X3) and rate limited (AC-X5)", () => {
  it("more than 50 000 rows is 422 export_too_large with the real number, nothing recorded", async () => {
    store.override = { rowCount: 73_001, rows: [row()], more: true };
    const r = await get(await signIn(t.A.org, "alice"));
    expect(r.status).toBe(422);
    expect(await problem(r)).toMatchObject({ code: "export_too_large", rows: 73_001 });
    expect(store.records).toEqual([]);
  });

  it("50 001 rows is 422 even when the store says `more` is false (the count decides too)", async () => {
    store.override = { rowCount: 50_001, rows: [row()], more: false };
    const r = await get(await signIn(t.A.org, "alice"));
    expect(r.status).toBe(422);
    expect(await problem(r)).toMatchObject({ code: "export_too_large", rows: 50_001 });
    expect(store.records).toEqual([]);
  });

  it("a read that hands back more rows than the cap is 422, never a file", async () => {
    store.override = {
      rowCount: 3,
      rows: Array.from({ length: 50_001 }, () => row()),
      more: false,
    };
    const r = await get(await signIn(t.A.org, "alice"));
    expect(r.status).toBe(422);
    expect(store.records).toEqual([]);
  });

  it("a read that hands back fewer rows than it counted is a 500, nothing recorded or sent", async () => {
    store.override = { rowCount: 5, rows: [row({ agentName: "PARTIAL-FILE" })], more: false };
    const r = await get(await signIn(t.A.org, "alice"));
    expect(r.status).toBe(500);
    expect(await r.text()).not.toContain("PARTIAL-FILE");
    expect(store.records).toEqual([]);
  });

  it("exactly 50 000 rows still passes", async () => {
    store.override = {
      rowCount: 50_000,
      rows: Array.from({ length: 50_000 }, () => row()),
      more: false,
    };
    expect((await get(await signIn(t.A.org, "alice"))).status).toBe(200);
  });

  it("a file over 32 MiB is 422 export_too_large, nothing recorded or sent", async () => {
    const big = "x".repeat(1_000_000);
    const rows = Array.from({ length: 40 }, () => row({ agentName: big }));
    store.override = { rowCount: 40, rows, more: false };
    const r = await get(await signIn(t.A.org, "alice"));
    expect(r.status).toBe(422);
    expect(await problem(r)).toMatchObject({ code: "export_too_large", rows: 40 });
    expect(store.records).toEqual([]);
  });

  it("the 32 MiB cap counts bytes, not characters", async () => {
    // 12 rows of 1 000 000 euro signs: about 12 million characters, about 36 million bytes.
    const rows = Array.from({ length: 12 }, () => row({ agentName: "€".repeat(1_000_000) }));
    store.override = { rowCount: 12, rows, more: false };
    const r = await get(await signIn(t.A.org, "alice"));
    expect(r.status).toBe(422);
    expect(await problem(r)).toMatchObject({ code: "export_too_large", rows: 12 });
    expect(store.records).toEqual([]);
  });

  it("a month just under the cap in bytes passes", async () => {
    const rows = Array.from({ length: 10 }, () => row({ agentName: "€".repeat(1_000_000) }));
    store.override = { rowCount: 10, rows, more: false };
    expect((await get(await signIn(t.A.org, "alice"))).status).toBe(200);
  });

  it("a request that fails the query does not use the hourly count", async () => {
    const p = await signIn(t.A.org, "alice");
    for (let i = 0; i < 12; i++) expect((await get(p, "?month=nope")).status).toBe(400);
    for (let i = 0; i < 10; i++) expect((await get(p)).status).toBe(200);
    expect((await get(p)).status).toBe(429);
  });

  it("10 an hour per org: the 11th is 429 with Retry-After, a 422 counts, another org is not affected", async () => {
    const a = await signIn(t.A.org, "alice");
    const b = await signIn(t.B.org, "bob");
    store.override = { rowCount: 60_000, rows: [], more: true };
    for (let i = 0; i < 10; i++) expect((await get(a)).status).toBe(422);
    store.override = null;
    const r = await get(a);
    expect(r.status).toBe(429);
    expect(Number(r.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect((await problem(r)).code).toBe("rate_limited");
    expect((await get(b)).status).toBe(200);
    // a second person of the same org shares the org's count
    expect((await get(await signIn(t.A.org, "alice2", "owner"))).status).toBe(429);
  });

  it("a limiter that cannot be read is 503, nothing read, recorded or sent", async () => {
    const p = await signIn(t.A.org, "alice");
    await t.db.execute(sql`drop function rate_limit_hit(text, integer, integer)`);
    const r = await get(p);
    expect([r.status, (await problem(r)).code]).toEqual([503, "service_unavailable"]);
    untouched();
  });
});

describe("two tenants (AC-X1)", () => {
  it("each session reads and records its own org only, whatever the query says", async () => {
    store.rows.set(t.A.org, [row({ agentName: "agent-of-A" })]);
    store.rows.set(t.B.org, [row({ agentName: "agent-of-B" }), row({ agentName: "agent-of-B" })]);
    const a = await signIn(t.A.org, "alice");
    const b = await signIn(t.B.org, "bob");
    const ra = await body(await get(a));
    expect(ra).toContain("agent-of-A");
    expect(ra).not.toContain("agent-of-B");
    const rb = await body(await get(b));
    expect(rb).toContain("agent-of-B");
    expect(rb).not.toContain("agent-of-A");
    expect(store.records.map((x) => [x.orgId, x.userId, x.rows])).toEqual([
      [t.A.org, a.userId, 1],
      [t.B.org, b.userId, 2],
    ]);
    // an org id in the query is an unknown parameter, never a scope
    expect((await get(a, `?month=2027-02&org_id=${t.B.org}`)).status).toBe(400);
  });
});
