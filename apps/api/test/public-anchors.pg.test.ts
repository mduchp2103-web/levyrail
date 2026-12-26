// REAL POSTGRES, ADR-035 §6.1, docs/api-spec-v1.md §6.6e: the four `GET /public/anchors*` routes through the
// real reader and `public_anchor_periods` (migration 0188), under role levyrail_app with no org in the session.
// Two tenants (A and B, a site each) have receipts in the same days' batches; the routes are global and public,
// so what is proved is that nothing of either tenant is in any answer, that a credential of either changes
// nothing, and that the days, the raw files and the refusals are those of the spec: a list newest first, a day
// served only when it is the one asked (a gap never serves the day before), a day with no chain record never
// listed, `.root` the batch's root and `.tst` the stored token's DER, and dates at the ends of the calendar
// (year 0001, 9999-12-31) answered without a database error.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { PublicAnchorPeriod, PublicAnchorsResponse } from "@levyrail/contracts/api";
import { createApiKey } from "@levyrail/db";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import {
  type AnchorLeafWorld,
  anchorLeafWorld,
} from "../../../packages/db/test/anchor-leaf-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { dbPublicAnchors } from "../src/db-public-anchors.js";
import { createApp } from "../src/index.js";
import { PEPPER } from "./actions-harness.js";

const BASE = "eip155:8453";
const evidence = { block: 46_000_000, block_time: "2026-12-17T00:16:04Z", read_at: "2026-12-17T00:20:00Z" }; // prettier-ignore

describePg("GET /public/anchors* (real Postgres)", () => {
  let pgx: FreshPostgres;
  let x: AnchorLeafWorld;
  let app: ReturnType<typeof createApp>;
  let seq = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    x = await anchorLeafWorld(pgx, "Public");
    expect(x.ten.A.site).not.toBe(x.ten.B.site);
    app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      publicAnchors: dbPublicAnchors(pgx.app),
    });
  });
  afterAll(async () => {
    await pgx.close();
  });
  beforeEach(async () => {
    await x.raw(async (c) => {
      for (const t of ["receipt_anchor_timestamp_events", "receipt_anchor_timestamps"])
        await c.query(`delete from ${t}`);
    });
    await x.clear();
    seq = 0;
  });

  const periodOf = async (batch: string) =>
    (await x.q<{ p: string }>("select period::text as p from receipt_anchor_batches where id = $1", [batch])).rows[0]?.p ?? ""; // prettier-ignore
  /** A chain's anchored event of `batch`. */
  const anchored = async (batch: string) => {
    seq++;
    const [attempt, tx] = [randomUUID(), `0x${randomBytes(32).toString("hex")}`];
    await x.raw(async (c) => {
      await c.query(
        `insert into receipt_anchor_attempts (id, batch_id, chain, attempt, from_address, raw_tx, tx_id, nonce, made_by)
         values ($1, $2, $3, $4::integer, $5, '\\x01', $6, $4::integer, 'worker')`,
        [attempt, batch, BASE, seq, `0x${"a".repeat(40)}`, tx],
      );
      await c.query(
        `insert into receipt_anchor_events (id, batch_id, chain, seq, state, attempt_id, evidence, made_by)
         values (gen_random_uuid(), $1, $2, $3, 'anchored', $4, $5, 'worker')`,
        [batch, BASE, seq, attempt, evidence],
      );
    });
    return tx;
  };
  /** A stored RFC 3161 token for `batch`. */
  const stamped = async (batch: string, token: Buffer) =>
    x.raw((c) =>
      c.query(
        `insert into receipt_anchor_timestamps (id, batch_id, attempt, nonce, job_id, outcome, token, token_sha256, gen_time, tsa, made_by)
         values (gen_random_uuid(), $1, 1, $2, gen_random_uuid(), 'stamped', $3, $4, '2026-12-17T00:30:00.123Z', 'TSA Example', 'worker')`,
        [batch, randomBytes(8), token, createHash("sha256").update(token).digest()],
      ),
    );
  /** Both tenants' receipts in `batch`, at leaves 1 and 2. */
  const both = async (batch: string) => {
    for (const [k, i] of [
      ["A", 1],
      ["B", 2],
    ] as const) {
      // prettier-ignore
      const signature = await x.signReceipt(k, 2);
      await x.receiptLeaf({ org: x.ten[k].org, signature, action: x.ten[k].action, batch }, i);
    }
  };
  /** A day with a chain's record, the tenants' receipts in it, and optionally a stamp. */
  const day = async (token?: Buffer) => {
    const b = await x.ownerBatch();
    await both(b);
    const tx = await anchored(b);
    if (token !== undefined) await stamped(b, token);
    return { batch: b, period: await periodOf(b), tx };
  };
  const get = (path: string, init?: RequestInit) => app.request(path, init);

  it("lists the days newest first, each as the contract's period, with nothing of either tenant", async () => {
    const token = randomBytes(300);
    const [old, mid, bare] = [await day(), await day(token), await x.ownerBatch()];
    await both(bare);
    const res = await get("/public/anchors");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=300");
    const text = await res.text();
    const body = PublicAnchorsResponse.parse(JSON.parse(text));
    // `bare` has no chain's record: not listed
    expect(body.periods.map((p) => p.period)).toEqual([mid.period, old.period]);
    expect(body.periods[0]?.timestamp?.status).toBe("stamped");
    expect(body.periods[1]).not.toHaveProperty("timestamp");
    expect(body.periods[1]?.chains[0]).toMatchObject({
      chain: BASE,
      status: "anchored",
      tx: old.tx,
    });
    // the list never carries the token
    expect(text).not.toContain(token.toString("hex"));
    expect(text).not.toContain(token.toString("base64"));
    // nothing of either tenant, or of the batches behind: no org, site, action, leaf, salt, path or batch id
    const secret = await x.q<{ v: string }>(
      `select org_id::text as v from receipt_anchor_leaves union all select action_id::text from receipt_anchor_leaves
       union all select encode(salt, 'hex') from receipt_anchor_leaves union all select encode(path, 'hex') from receipt_anchor_leaves
       union all select encode(leaf_hash, 'hex') from receipt_anchor_leaves union all select id::text from receipt_anchor_batches`,
    ); // prettier-ignore
    expect(secret.rows.length).toBeGreaterThan(10);
    for (const s of [
      ...secret.rows.map((r) => r.v),
      x.ten.A.org,
      x.ten.B.org,
      x.ten.A.site,
      x.ten.B.site,
    ])
      expect(text).not.toContain(s);
  });

  it("serves one day, its `.root` (32 raw bytes) and its `.tst` (the stored DER), as attachments", async () => {
    const token = randomBytes(300);
    const d = await day(token);
    const one = await get(`/public/anchors/${d.period}`);
    expect(one.status).toBe(200);
    const parsed = PublicAnchorPeriod.parse(await one.json());
    const list = PublicAnchorsResponse.parse(await (await get("/public/anchors")).json());
    expect(list.periods).toEqual([parsed]);
    const rootRow = await x.q<{ root: Buffer }>(
      "select root from receipt_anchor_batches where id = $1",
      [d.batch],
    );
    const root = await get(`/public/anchors/${d.period}.root`);
    expect(root.headers.get("content-disposition")).toBe(`attachment; filename="${d.period}.root"`);
    const rootBytes = Buffer.from(await root.arrayBuffer());
    expect(rootBytes.equals(rootRow.rows[0]?.root ?? Buffer.alloc(0))).toBe(true);
    expect(rootBytes.toString("hex")).toBe(parsed.root);
    const tst = await get(`/public/anchors/${d.period}.tst`);
    expect(tst.status).toBe(200);
    expect(tst.headers.get("content-type")).toBe("application/octet-stream");
    expect(tst.headers.get("content-disposition")).toBe(`attachment; filename="${d.period}.tst"`);
    expect(tst.headers.get("x-content-type-options")).toBe("nosniff");
    expect(Buffer.from(await tst.arrayBuffer()).equals(token)).toBe(true);
  });

  it("none of either tenant's org, site, action or leaf values is in any of the four answers", async () => {
    const d = await day(randomBytes(120));
    const secret = await x.q<{ v: string }>(
      `select org_id::text as v from receipt_anchor_leaves union all select action_id::text from receipt_anchor_leaves
       union all select encode(salt, 'hex') from receipt_anchor_leaves union all select encode(path, 'hex') from receipt_anchor_leaves
       union all select encode(leaf_hash, 'hex') from receipt_anchor_leaves union all select id::text from receipt_anchor_batches`,
    ); // prettier-ignore
    const values = [
      ...secret.rows.map((r) => r.v),
      x.ten.A.org,
      x.ten.B.org,
      x.ten.A.site,
      x.ten.B.site,
    ];
    for (const p of ["", `/${d.period}`, `/${d.period}.root`, `/${d.period}.tst`]) {
      const res = await get(`/public/anchors${p}`);
      expect([p, res.status]).toEqual([p, 200]);
      const bytes = Buffer.from(await res.arrayBuffer());
      for (const v of values) {
        expect([p, bytes.toString("latin1").includes(v)]).toEqual([p, false]);
        if (/^[0-9a-f]+$/.test(v))
          expect([p, bytes.includes(Buffer.from(v, "hex"))]).toEqual([p, false]);
      }
    }
  });

  it("the switch off: no reader, so every route is 404 although the database holds days", async () => {
    const d = await day(randomBytes(64));
    const off = createApp({ db: pgx.app, apiKey: { pepper: PEPPER } });
    for (const p of ["", `/${d.period}`, `/${d.period}.root`, `/${d.period}.tst`])
      expect([p, (await off.request(`/public/anchors${p}`)).status]).toEqual([p, 404]);
    expect((await get("/public/anchors")).status).toBe(200);
  });

  it("the reader gives the token only when asked for it, and the stored bytes then", async () => {
    const token = randomBytes(200);
    const d = await day(token);
    const reader = dbPublicAnchors(pgx.app);
    const [without] = await reader.days(null, 25, false);
    const [withIt] = await reader.days(null, 25, true);
    expect(without?.period).toBe(d.period);
    expect(without?.token).toBeNull();
    expect(Buffer.from(withIt?.token ?? []).equals(token)).toBe(true);
  });

  it("`.tst` is 404 until the day is stamped, and the day's JSON and `.root` are served meanwhile", async () => {
    const d = await day();
    expect((await get(`/public/anchors/${d.period}.tst`)).status).toBe(404);
    expect((await get(`/public/anchors/${d.period}.root`)).status).toBe(200);
    expect((await get(`/public/anchors/${d.period}`)).status).toBe(200);
  });

  it("a day with no batch, with no chain's record, or a gap is 404; a gap never serves the day before", async () => {
    const [a, b] = [await day(), await day()];
    const bare = await x.ownerBatch();
    await both(bare);
    const gap = new Date(Date.parse(`${b.period}T00:00:00Z`) + 3 * 86_400_000)
      .toISOString()
      .slice(0, 10);
    for (const period of [await periodOf(bare), gap, "2026-12-01"])
      for (const suffix of ["", ".root", ".tst"])
        expect([period, suffix, (await get(`/public/anchors/${period}${suffix}`)).status]).toEqual([period, suffix, 404]); // prettier-ignore
    expect((await get(`/public/anchors/${a.period}`)).status).toBe(200);
    expect((await get(`/public/anchors/${b.period}`)).status).toBe(200);
  });

  it("`before` is strict and `limit` counts listed days only", async () => {
    const d = [await day(), await day(), await day()];
    const p = d.map((x) => x.period);
    const list = async (q: string) =>
      PublicAnchorsResponse.parse(await (await get(`/public/anchors?${q}`)).json()).periods.map(
        (x) => x.period,
      );
    expect(await list("limit=2")).toEqual([p[2], p[1]]);
    expect(await list(`before=${p[2]}`)).toEqual([p[1], p[0]]);
    expect(await list(`before=${p[1]}&limit=1`)).toEqual([p[0]]);
    expect(await list(`before=${p[0]}`)).toEqual([]);
  });

  it("the ends of the calendar are answered, never a database error", async () => {
    await day();
    const answers = await Promise.all(
      [
        "/public/anchors?before=9999-12-31",
        "/public/anchors?before=0001-01-01",
        "/public/anchors/9999-12-30",
        "/public/anchors/9999-12-31",
        "/public/anchors/0001-01-01",
        "/public/anchors/0000-01-01",
      ].map(async (p) => [p, (await get(p)).status] as const),
    );
    expect(answers).toEqual([
      ["/public/anchors?before=9999-12-31", 200],
      ["/public/anchors?before=0001-01-01", 200],
      ["/public/anchors/9999-12-30", 404],
      ["/public/anchors/9999-12-31", 404],
      ["/public/anchors/0001-01-01", 404],
      ["/public/anchors/0000-01-01", 404],
    ]);
  });

  it("a key or a session of either tenant, or none, changes nothing (global and public)", async () => {
    await day(randomBytes(64));
    const plain = await (await get("/public/anchors")).text();
    for (const k of ["A", "B"] as const) {
      const key = (
        await createApiKey(pgx.admin, x.ten[k].org, ["receipts:read"], { pepper: PEPPER })
      ).key;
      for (const headers of [
        { Authorization: `Bearer ${key}` },
        { Cookie: "lr_session=whatever" },
      ]) {
        const res = await get("/public/anchors", { headers });
        expect(res.status).toBe(200);
        expect(await res.text()).toBe(plain);
      }
    }
  });
});
