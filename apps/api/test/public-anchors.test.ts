// ADR-035 §6.1, docs/api-spec-v1.md §6.6e: `GET /public/anchors`, `/public/anchors/{period}`, `/{period}.tst`
// and `/{period}.root`. No database: the routes read through an injected reader (the real one calls
// `public_anchor_periods`, tested on PostgreSQL in its own file). Proved: the list and the day are shaped as the
// contract says (hex root, RFC 3339 times with milliseconds, no `timestamp` key without a stamp) and carry only
// the contract's members; `limit` is 25 when absent and `before` is passed as received; a bad query is a 400 and
// the reader is never asked; one day is asked as (period + 1 day, 1) and served only when the row's period is the
// one asked; `.root` and `.tst` are the raw bytes as attachments with `nosniff`; every other path is the same
// generic 404 and never reaches the reader; no credential is read; a reader that fails, or a row that does not
// meet the contract, is a 500 that names nothing; the closed gate and the per-IP limiter are on the path.
import { PublicAnchorPeriod, PublicAnchorsResponse } from "@levyrail/contracts/api";
import type { Db } from "@levyrail/db";
import { describe, expect, it } from "vitest";
import type { PublicAnchorRow, PublicAnchorsReader } from "../src/routes/public-anchors.js";
import { createApp } from "../src/index.js";

const BASE = "eip155:8453";
const TX = `0x${"c".repeat(64)}`;
const root = (n: number) => Buffer.alloc(32, n);
const row = (period: string, n = 1, over: Partial<PublicAnchorRow> = {}): PublicAnchorRow => ({
  period,
  tree_size: 16,
  root: root(n),
  chains: [
    {
      chain: BASE,
      tx: TX,
      status: "anchored",
      block: "46000000",
      block_time: "2026-12-17T00:16:04Z",
    },
  ],
  stamp: {
    status: "stamped",
    gen_time: "2026-12-17T00:17:00Z",
    tsa: "tsa.example",
    token_sha256: "d".repeat(64),
  },
  token: Buffer.from([0x30, 0x03, 0x02, 0x01, n]),
  ...over,
});

const fake = (rows: PublicAnchorRow[]) => {
  const calls: [string | null, number, boolean][] = [];
  const reader: PublicAnchorsReader = {
    days: (before, limit, withToken) => {
      calls.push([before, limit, withToken]);
      // as the function does: the days strictly before `before`, newest first, at most `limit`
      return Promise.resolve(
        rows
          .filter((r) => before === null || r.period < before)
          .sort((a, b) => (a.period < b.period ? 1 : -1))
          .slice(0, limit)
          .map((r) => (withToken ? r : { ...r, token: null })),
      );
    },
  };
  return { reader, calls };
};
const base = { db: null as unknown as Db, apiKey: { pepper: "p".repeat(40) } };
const appOf = (rows: PublicAnchorRow[], extra: Record<string, unknown> = {}) => {
  const f = fake(rows);
  return { ...f, app: createApp({ ...base, publicAnchors: f.reader, ...extra }) };
};
const DAYS = [row("2026-12-24", 3), row("2026-12-23", 2), row("2026-12-17", 1)];

describe("GET /public/anchors (ADR-035 §6.1)", () => {
  it("lists the days newest first, shaped as the contract says, with the five-minute public cache", async () => {
    const { app, calls } = appOf(DAYS);
    const res = await app.request("/public/anchors");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=300");
    expect(res.headers.get("set-cookie")).toBeNull();
    const body = PublicAnchorsResponse.parse(await res.json());
    expect(body.periods.map((p) => p.period)).toEqual(["2026-12-24", "2026-12-23", "2026-12-17"]);
    expect(body.periods[0]?.root).toBe("03".repeat(32));
    expect(body.periods[0]?.chains[0]?.block_time).toBe("2026-12-17T00:16:04.000Z");
    expect(body.periods[0]?.timestamp?.gen_time).toBe("2026-12-17T00:17:00.000Z");
    // 25 when absent (spec §1.9), every day when `before` is absent
    expect(calls).toEqual([[null, 25, false]]);
  });

  it("holds only the contract's members: no token, no batch, leaf, salt, path or tenant", async () => {
    const { app } = appOf([row("2026-12-24", 3, { token: Buffer.from("secret-der") })]);
    const text = await (await app.request("/public/anchors")).text();
    const day = (JSON.parse(text) as { periods: Record<string, unknown>[] }).periods[0] ?? {};
    expect(Object.keys(day).sort()).toEqual(["chains", "period", "root", "timestamp", "tree_size"]);
    expect(text).not.toContain('"token"');
  });

  it("a day with no stamp has no `timestamp` key", async () => {
    const { app } = appOf([row("2026-12-24", 3, { stamp: null, token: null })]);
    const body = (await (await app.request("/public/anchors")).json()) as { periods: object[] };
    expect(body.periods[0]).not.toHaveProperty("timestamp");
    expect(PublicAnchorsResponse.safeParse(body).success).toBe(true);
  });

  it("passes `before` and `limit` as received and serves the days strictly before `before`", async () => {
    const { app, calls } = appOf(DAYS);
    const res = await app.request("/public/anchors?before=2026-12-24&limit=1");
    expect(calls).toEqual([["2026-12-24", 1, false]]);
    const body = PublicAnchorsResponse.parse(await res.json());
    expect(body.periods.map((p) => p.period)).toEqual(["2026-12-23"]);
    const none = await app.request("/public/anchors?before=2026-12-17&limit=100");
    expect(PublicAnchorsResponse.parse(await none.json()).periods).toEqual([]);
    expect(calls[1]).toEqual(["2026-12-17", 100, false]);
  });

  it("a malformed or unknown parameter is a 400 validation_failed and the reader is not asked", async () => {
    const { app, calls } = appOf(DAYS);
    const bad = [
      "limit=0",
      "limit=101",
      "limit=abc",
      "limit=05",
      "limit=",
      "limit=1&limit=2",
      "before=2026-02-30",
      "before=2026-12-1",
      "before=yesterday",
      "before=",
      "since=2026-12-01",
      "org_id=x",
    ];
    for (const q of bad) {
      const res = await app.request(`/public/anchors?${q}`);
      expect([q, res.status]).toEqual([q, 400]);
      expect(((await res.json()) as { code?: string }).code).toBe("validation_failed");
    }
    expect(calls).toEqual([]);
  });
});

describe("GET /public/anchors/{period} (ADR-035 §6.1)", () => {
  it("serves one day, the same object as the list, asked as (period + 1 day, 1)", async () => {
    const { app, calls } = appOf(DAYS);
    const res = await app.request("/public/anchors/2026-12-23");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=300");
    const day = PublicAnchorPeriod.parse(await res.json());
    expect(day.period).toBe("2026-12-23");
    expect(day.root).toBe("02".repeat(32));
    expect(calls).toEqual([["2026-12-24", 1, false]]);
    const list = PublicAnchorsResponse.parse(await (await app.request("/public/anchors")).json());
    expect(list.periods).toContainEqual(day);
  });

  it("adds the day across a month, a year and a leap day", async () => {
    const cases: [string, string][] = [
      ["2026-01-31", "2026-02-01"],
      ["2026-12-31", "2027-01-01"],
      ["2028-02-28", "2028-02-29"],
      ["2028-02-29", "2028-03-01"],
      ["2027-02-28", "2027-03-01"],
    ];
    for (const [period, next] of cases) {
      const { app, calls } = appOf([row(period)]);
      expect([period, (await app.request(`/public/anchors/${period}`)).status]).toEqual([period, 200]); // prettier-ignore
      expect(calls).toEqual([[next, 1, false]]);
    }
  });

  it("a gap never serves the day before: the row's period must be the one asked", async () => {
    // 2026-12-20 has no batch; the function's newest day before 2026-12-21 is 2026-12-17
    const { app } = appOf(DAYS);
    const res = await app.request("/public/anchors/2026-12-20");
    expect(res.status).toBe(404);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("every refusal is the same generic 404, byte for byte, and only a well-formed date reaches the reader", async () => {
    const { app, calls } = appOf(DAYS);
    const unknown = await app.request("/public/anchors/2026-12-20");
    const generic = await unknown.text();
    expect(calls.length).toBe(1);
    const paths = [
      "/public/anchors/2026-12-24.tst.root",
      "/public/anchors/2026-12-24.root.tst",
      "/public/anchors/2026-12-24.json",
      "/public/anchors/2026-12-24.",
      "/public/anchors/2026-12-24.TST",
      "/public/anchors/2026-12-24.root.",
      "/public/anchors/2026-12-24x",
      "/public/anchors/2026-12-24/x",
      "/public/anchors/2026-12-24/",
      "/public/anchors/2026-2-24",
      "/public/anchors/02026-12-24",
      "/public/anchors/2026-13-01",
      "/public/anchors/2026-02-30",
      "/public/anchors/2027-02-29",
      "/public/anchors/2026-00-10",
      "/public/anchors/%32026-12-24",
      "/public/anchors/2026-12-24%00",
      "/public/anchors/latest",
      "/public/anchors/.tst",
      "/public/anchors/.root",
    ];
    for (const p of paths) {
      const res = await app.request(p);
      expect([p, res.status]).toEqual([p, 404]);
      expect([p, await res.text()]).toEqual([p, generic]);
    }
    expect(calls.length).toBe(1);
  });
});

describe("GET /public/anchors/{period}.root and .tst (ADR-035 §6.1)", () => {
  const attachment = (period: string, ext: string) => `attachment; filename="${period}.${ext}"`;

  it("`.root` is the 32 raw bytes as an attachment, `nosniff`, cached five minutes", async () => {
    const { app, calls } = appOf(DAYS);
    const res = await app.request("/public/anchors/2026-12-24.root");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/octet-stream");
    expect(res.headers.get("content-disposition")).toBe(attachment("2026-12-24", "root"));
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("cache-control")).toBe("public, max-age=300");
    expect(Buffer.from(await res.arrayBuffer())).toEqual(root(3));
    expect(calls).toEqual([["2026-12-25", 1, false]]);
  });

  it("`.tst` is the stored token's DER, as an attachment, `nosniff`; 404 until the day is stamped", async () => {
    const { app } = appOf([...DAYS, row("2026-12-25", 4, { stamp: null, token: null })]);
    const res = await app.request("/public/anchors/2026-12-24.tst");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/octet-stream");
    expect(res.headers.get("content-disposition")).toBe(attachment("2026-12-24", "tst"));
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("cache-control")).toBe("public, max-age=300");
    expect([...Buffer.from(await res.arrayBuffer())]).toEqual([0x30, 0x03, 0x02, 0x01, 3]);
    const none = await app.request("/public/anchors/2026-12-25.tst");
    expect(none.status).toBe(404);
    expect(none.headers.get("cache-control")).toBe("no-store");
    // the day's root is still served
    expect((await app.request("/public/anchors/2026-12-25.root")).status).toBe(200);
  });

  it("a day with no batch is 404 for each form", async () => {
    const { app } = appOf(DAYS);
    for (const suffix of ["", ".tst", ".root"])
      expect((await app.request(`/public/anchors/2026-12-20${suffix}`)).status).toBe(404);
  });
});

describe("the routes are public and global", () => {
  it("answer the same with no credential, a key, a cookie or a tenant header (no tenant scope)", async () => {
    const { app } = appOf(DAYS);
    const plain = await (await app.request("/public/anchors")).text();
    for (const headers of [
      { Authorization: "Bearer lr_live_tenant_a" },
      { Authorization: "Bearer not-a-key" },
      { Cookie: "lr_session=whatever" },
      { "Levyrail-Org": "00000000-0000-4000-8000-000000000001" },
    ]) {
      const res = await app.request("/public/anchors", { headers });
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(plain);
    }
  });

  it("only GET is served", async () => {
    const { app, calls } = appOf(DAYS);
    for (const path of [
      "/public/anchors",
      "/public/anchors/2026-12-24",
      "/public/anchors/2026-12-24.root",
    ])
      for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
        const res = await app.request(path, { method });
        expect([path, method, [404, 405].includes(res.status)]).toEqual([path, method, true]);
      }
    expect(calls).toEqual([]);
  });

  it("no reader wired: the routes are not mounted (the generic 404), never an empty list that looks complete", async () => {
    const app = createApp(base);
    for (const p of ["/public/anchors", "/public/anchors/2026-12-24"])
      expect((await app.request(p)).status).toBe(404);
  });
});

describe("failures", () => {
  it("a reader that fails is a 500 with no-store that names nothing, and the log holds the class only", async () => {
    const logged: string[] = [];
    const keep = (...a: unknown[]) =>
      logged.push(a.map((x) => (x instanceof Error ? `${x.name}: ${x.message}` : String(x))).join(" ")); // prettier-ignore
    const reader: PublicAnchorsReader = {
      days: () =>
        Promise.reject(new Error("select * from public_anchor_periods('2026-12-01') canary-77")),
    };
    const app = createApp({
      ...base,
      publicAnchors: reader,
      logger: { error: keep, warn: () => {}, info: () => {} },
    } as never);
    for (const p of [
      "/public/anchors",
      "/public/anchors/2026-12-24",
      "/public/anchors/2026-12-24.root",
    ]) {
      const res = await app.request(p);
      expect([p, res.status]).toEqual([p, 500]);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.text()).not.toContain("canary-77");
    }
    expect(logged.length).toBeGreaterThan(0);
    expect(logged.join("\n")).not.toContain("canary-77");
    expect(logged.join("\n")).not.toContain("2026-12-01");
    // nor the day asked, nor a `before`
    await app.request("/public/anchors?before=2026-11-05");
    for (const asked of ["2026-12-24", "2026-12-25", "2026-11-05", "public_anchor_periods"])
      expect(logged.join("\n")).not.toContain(asked);
  });

  it("a row that does not meet the contract is never served: a 500, not a wrong body", async () => {
    const wrong: PublicAnchorRow[] = [
      row("2026-12-24", 1, { root: Buffer.alloc(31, 1) }),
      row("2026-12-24", 1, { tree_size: 17 }),
      row("2026-12-24", 1, { chains: [] }),
      row("2026-12-24", 1, { period: "2026-13-40" }),
    ];
    for (const r of wrong) {
      const { app } = appOf([r]);
      // a row whose period is not a date is only ever listed: no path names it
      const paths = ["/public/anchors"];
      if (r.period === "2026-12-24")
        paths.push("/public/anchors/2026-12-24", "/public/anchors/2026-12-24.root", "/public/anchors/2026-12-24.tst"); // prettier-ignore
      for (const p of paths) {
        const res = await app.request(p);
        expect([JSON.stringify(r.period), p, res.status]).toEqual([JSON.stringify(r.period), p, 500]); // prettier-ignore
        expect(res.headers.get("cache-control")).toBe("no-store");
      }
    }
  });
});

describe("dates PostgreSQL would refuse never reach the reader", () => {
  it("a day past the last or before the first is a 404, and `before` in year 0000 a 400", async () => {
    const { app, calls } = appOf(DAYS);
    for (const suffix of ["", ".tst", ".root"])
      for (const period of ["9999-12-31", "0000-01-01", "0000-12-31"]) {
        const res = await app.request(`/public/anchors/${period}${suffix}`);
        expect([period + suffix, res.status]).toEqual([period + suffix, 404]);
      }
    for (const before of ["0000-01-01", "0000-06-15"]) {
      const res = await app.request(`/public/anchors?before=${before}`);
      expect([before, res.status]).toEqual([before, 400]);
    }
    expect(calls).toEqual([]);
    // the ends that do exist are asked
    await app.request("/public/anchors/9999-12-30");
    await app.request("/public/anchors/0001-01-01");
    await app.request("/public/anchors?before=9999-12-31");
    expect(calls).toEqual([
      ["9999-12-31", 1, false],
      ["0001-01-02", 1, false],
      ["9999-12-31", 25, false],
    ]);
  });
});

describe("rows the contract or the database rule out are a 500, never served", () => {
  const status = async (rows: PublicAnchorRow[], path: string) =>
    (await appOf(rows).app.request(path)).status;
  const D = "2026-12-24";

  it("a token is asked for the `.tst` file only, and it must go with a stamped day", async () => {
    const { app, calls } = appOf(DAYS);
    await app.request(`/public/anchors/${D}.tst`);
    await app.request(`/public/anchors/${D}.root`);
    await app.request(`/public/anchors/${D}`);
    expect(calls.map((c) => c[2])).toEqual([true, false, false]);
    const pending = { status: "pending", gen_time: null, tsa: null, token_sha256: null } as const;
    // a token without a stamped day, a stamped day without a token, a pending day with none: 500, 500, 404
    expect(
      await status([row(D, 1, { stamp: pending, token: null })], `/public/anchors/${D}.tst`),
    ).toBe(404);
    expect(await status([row(D, 1, { stamp: null })], `/public/anchors/${D}.tst`)).toBe(500);
    expect(await status([row(D, 1, { token: null })], `/public/anchors/${D}.tst`)).toBe(500);
  });

  it("an invalid time, rows out of order or twice, and a key the contract does not have", async () => {
    const chain = row(D).chains[0];
    const bad: PublicAnchorRow[][] = [
      [row(D, 1, { chains: [{ ...chain, block_time: "not a time" } as never] })],
      [row(D, 1, { stamp: { ...row(D).stamp, gen_time: "not a time" } as never })],
      [row("2026-12-23", 1), row("2026-12-24", 2)],
      [row(D, 1), row(D, 2)],
      [row(D, 1, { chains: [{ ...chain, batch_id: "x" } as never] })],
      [row(D, 1, { stamp: { ...row(D).stamp, extra: 1 } as never })],
    ];
    for (const [i, rows] of bad.entries()) {
      // a reader that hands the rows over as they are (the fake sorts them)
      const app = createApp({ ...base, publicAnchors: { days: () => Promise.resolve(rows) } });
      const res = await app.request("/public/anchors");
      expect([i, res.status]).toEqual([i, 500]);
      expect(await res.text()).not.toContain("batch_id");
    }
  });

  it("a column the contract does not have is dropped, not served", async () => {
    const extra = { ...row(D, 1), batch_id: "b-77", org_id: "o-77", leaf: "l-77" };
    const { app } = appOf([extra]);
    for (const p of ["/public/anchors", `/public/anchors/${D}`]) {
      const text = await (await app.request(p)).text();
      for (const word of ["b-77", "o-77", "l-77", "batch_id", "org_id"])
        expect([p, text.includes(word)]).toEqual([p, false]);
    }
  });

  it("an escaped dot is not the suffix", async () => {
    const { app, calls } = appOf(DAYS);
    expect((await app.request(`/public/anchors/${D}%2Etst`)).status).toBe(404);
    expect(calls).toEqual([]);
  });
});

describe("the gate and the limiter of /public/*", () => {
  it("a closed role gate answers first (503, Retry-After 5) and the reader is never asked", async () => {
    const f = fake(DAYS);
    const app = createApp({ ...base, publicAnchors: f.reader, roleGate: () => false });
    const res = await app.request("/public/anchors");
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("5");
    expect(f.calls).toEqual([]);
  });

  it("with the gate open the per-IP public limiter is on the path: a database that cannot count makes it a 503 (without it, a 200)", async () => {
    const broken = { execute: () => Promise.reject(new Error("down")) } as unknown as Db;
    const f = fake(DAYS);
    const deps = { db: broken, apiKey: base.apiKey, roleGate: () => true, publicAnchors: f.reader };
    expect((await createApp(deps).request("/public/anchors")).status).toBe(200);
    const limited = createApp({
      ...deps,
      rateLimit: {
        ipHashKey: "k".repeat(32),
        trustedProxyHops: 0,
        socketAddress: () => "203.0.113.9",
      },
    });
    for (const p of [
      "/public/anchors",
      "/public/anchors/2026-12-24",
      "/public/anchors/2026-12-24.tst",
    ]) {
      const res = await limited.request(p);
      expect([p, res.status]).toEqual([p, 503]);
      expect(res.headers.get("retry-after")).toBe("5");
    }
  });
});
