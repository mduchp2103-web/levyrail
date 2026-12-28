// The lane of the checks of a public page (ADR-038 §2.4, §2.7) on a real PostgreSQL, with the reader
// replaced by answers it can give (its own tests are in packages/bounded-http). Two customer orgs
// have their own verifications waiting beside it.
import { randomUUID } from "node:crypto";
import type { PublicPageRead } from "@levyrail/bounded-http";
import { createPublicCheck, newPublicVerificationId, publicCheckResult } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { H, type Org, verificationWorld } from "../../../packages/db/test/verification-fixtures.js";
import {
  PUBLIC_CHECK_EXPIRE_MS,
  PUBLIC_CHECK_LEASE_SECONDS,
  PUBLIC_CHECK_LIMITS,
  PUBLIC_CHECK_SWEEP_MS,
  publicCheckOn,
  publicCheckPass,
  publicCheckRecord,
} from "../src/verify/public-check-pass.js";

const TEXT = "The library is open today";
const filler = "Opening hours and news of the town library. ".repeat(8);
const trace = { host: "www.example.org", redirects: 1, addressClass: "public" as const };
const page = (text: string): PublicPageRead => ({
  ...trace,
  kind: "page",
  status: 200,
  finalUrl: "https://www.example.org/a",
  type: "text/html",
  text: `<html><body><p>${text}</p></body></html>`,
  characterSet: "utf-8",
  bytes: 900,
  sha256: H,
  wholeBody: true,
});

it("is on only for the exact value", () => {
  expect(publicCheckOn({ LEVYRAIL_PUBLIC_CHECK: "on" })).toBe(true);
  for (const v of [undefined, "", "off", "ON", "true", "1", " on", "on "])
    expect(publicCheckOn(v === undefined ? {} : { LEVYRAIL_PUBLIC_CHECK: v }), String(v)).toBe(false); // prettier-ignore
});

describePg("the lane of the public checks (real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: ReturnType<typeof verificationWorld>;
  let a: Org;
  let b: Org;
  let n = 0;
  let log: string[] = [];
  beforeAll(async () => {
    pgx = await freshPostgres();
    w = verificationWorld(pgx, "public-lane");
    [a, b] = await w.pair();
  }, 60_000);
  beforeEach(() => {
    log = [];
  });
  afterAll(async () => {
    await pgx.close();
  });

  const make = async () => {
    const m = { id: randomUUID(), publicId: newPublicVerificationId(), url: `https://site${++n}.example.org/a` }; // prettier-ignore
    await createPublicCheck(pgx.app, { verificationId: m.id, publicId: m.publicId, url: m.url, site: new URL(m.url).hostname, contains: TEXT, expectedSha256: H, secretSha256: H }); // prettier-ignore
    return m;
  };
  const result = (m: { publicId: string }) => publicCheckResult(pgx.app, m.publicId, H);
  const pass = (read: (url: string) => Promise<PublicPageRead>, on = true, now?: () => number) =>
    publicCheckPass({ on, read, log: (l) => log.push(l), ...(now === undefined ? {} : { now }) });
  const go = () => false;

  it("reads each check once and stores its verdict; no customer's read is touched", async () => {
    const [mine, theirs] = [await w.create(a), await w.create(b)];
    const made = [await make(), await make(), await make(), await make(), await make()];
    const answers: PublicPageRead[] = [
      page(`${TEXT}. ${filler}`),
      page(filler),
      { ...trace, kind: "not_found", status: 404 },
      { ...trace, kind: "unread", code: "http_status", status: 503 },
      { kind: "unread", code: "address_not_a_public_name", host: null, status: null, redirects: 0, addressClass: null }, // prettier-ignore
    ];
    const asked: string[] = [];
    const run = pass((url) => {
      asked.push(url);
      return Promise.resolve(answers[made.findIndex((m) => m.url === url)] as PublicPageRead);
    });
    expect(await run(pgx.worker, go)).toBe(5);
    expect(asked.sort()).toEqual(made.map((m) => m.url).sort());
    expect(await Promise.all(made.map(async (m) => [(await result(m))?.verdict, (await result(m))?.code]))).toEqual([["VERIFIED", null], ["MISMATCH", "text"], ["NOT_FOUND", "page_not_found"], ["UNVERIFIABLE", "http_status"], ["UNVERIFIABLE", "address_refused"]]); // prettier-ignore
    const [stored] = await w.rows("verification_checks", made[0]?.id ?? "");
    expect(stored?.["evidence"]).toEqual({ fetched_at: expect.any(String) as string, redirects: 1, address_class: "public", status: 200, type: "text/html", bytes: 900 }); // prettier-ignore
    expect(await run(pgx.worker, go)).toBe(0);
    for (const v of [mine, theirs])
      expect((await w.verification(v.id))?.["state"], "a customer's waits for its own lane").toBe("reading"); // prettier-ignore
    expect(log).toEqual([]);
  });

  it("two passes at once read at most two, and a check asked for meanwhile does not wait for a slow read", async () => {
    let now = 0;
    let most = 0;
    let free: () => void = () => undefined;
    const slow = new Promise<void>((r) => (free = r));
    const first = await make();
    const made = [first];
    const read = async (url: string) => {
      most = Math.max(most, ++now);
      if (url === first.url) await slow;
      else await new Promise((r) => setTimeout(r, 30));
      now -= 1;
      return page(`${TEXT}. ${filler}`);
    };
    const running = [pass(read)(pgx.worker, go), pass(read)(pgx.worker, go)];
    await new Promise((r) => setTimeout(r, 200));
    made.push(await make(), await make(), await make());
    for (let i = 0; i < 60 && (await result(made[3] as typeof first))?.state !== "done"; i++)
      await new Promise((r) => setTimeout(r, 50));
    expect((await result(made[3] as typeof first))?.state).toBe("done");
    expect((await result(first))?.state, "the slow one still reads").toBe("reading");
    free();
    await Promise.all(running);
    expect(most).toBe(2);
    expect((await result(first))?.verdict).toBe("VERIFIED");
  });

  it("a read that fails ends its check at once, unread, and is not read again", async () => {
    const m = await make();
    let reads = 0;
    const run = pass(() => {
      reads += 1;
      return Promise.reject(new Error(`secret ${m.url}`));
    });
    expect(await run(pgx.worker, go)).toBe(0);
    expect(await run(pgx.worker, go)).toBe(0);
    expect(reads).toBe(1);
    expect(log).toEqual(["public check: read_interrupted answer=none class=Error"]);
    expect(await result(m)).toMatchObject({ verdict: "UNVERIFIABLE", code: "read_interrupted" });
    expect(await w.verification(m.id)).toMatchObject({ payload: null, matched_by: null });
  });

  it("so does an answer the database does not take; the line names the case, not the page", async () => {
    const m = await make();
    const run = pass(() => Promise.resolve({ ...trace, kind: "unread", code: "http_status", status: 1000 })); // prettier-ignore
    expect(await run(pgx.worker, go)).toBe(0);
    expect(log).toEqual(["public check: read_interrupted answer=http_status class=VerificationDbError 23514"]); // prettier-ignore
    expect(await result(m)).toMatchObject({ verdict: "UNVERIFIABLE", code: "read_interrupted" });
  });

  it("a store that fails once keeps the verdict: the page is read once, its answer stored again", async () => {
    const m = await make();
    let reads = 0;
    let fails = 1;
    const run = pass(() => {
      reads += 1;
      return Promise.resolve(page(`${TEXT}. ${filler}`));
    });
    const db = new Proxy(pgx.worker, {
      get: (target, key) =>
        key !== "execute"
          ? (Reflect.get(target, key) as unknown)
          : (q: Parameters<typeof target.execute>[0]) => {
              const record = JSON.stringify(q).includes("record_public_check");
              if (record && fails-- > 0)
                return Promise.reject(Object.assign(new Error("gone"), { code: "57P01" }));
              return target.execute(q);
            },
    });
    expect(await run(db, go)).toBe(1);
    expect(reads).toBe(1);
    expect(log).toEqual(["public check: stored at the second try answer=page class=VerificationDbError 57P01"]); // prettier-ignore
    expect(await result(m)).toMatchObject({ verdict: "VERIFIED" });
  });

  it("a check whose lease is over is left to the next claim", async () => {
    const m = await make();
    const run = pass(async () => {
      await w.expire(m.id);
      return page(`${TEXT}. ${filler}`);
    });
    const only = { claims: 0 };
    expect(await run(pgx.worker, () => only.claims++ > 0)).toBe(0);
    expect(log).toEqual(["public check: not stored answer=page class=VerificationDbError 55P03"]);
    expect((await result(m))?.state).toBe("reading");
    expect(await run(pgx.worker, go)).toBe(0);
    expect(await result(m)).toMatchObject({ code: "read_interrupted" });
  });

  it("switched off: reads nothing and ends what waits, once a minute; stopped: claims nothing", async () => {
    let t = 1_000_000;
    let reads = 0;
    const read = () => {
      reads += 1;
      return Promise.resolve(page(TEXT));
    };
    const off = pass(read, false, () => t);
    const m = await make();
    expect(await off(pgx.worker, go)).toBe(0);
    expect(await result(m)).toMatchObject({ verdict: "UNVERIFIABLE", code: "switched_off" });
    const later = await make();
    t += PUBLIC_CHECK_SWEEP_MS - 1;
    await off(pgx.worker, go);
    expect((await result(later))?.state).toBe("reading");
    expect(await pass(read)(pgx.worker, () => true)).toBe(0);
    expect((await result(later))?.state).toBe("reading");
    t += 1;
    await off(pgx.worker, go);
    expect(await result(later)).toMatchObject({ code: "switched_off" });
    expect(reads).toBe(0);
  });

  it("clears the addresses of old checks, at the start and then once an hour", async () => {
    let t = 1_000_000;
    const run = pass(() => Promise.resolve(page(TEXT)), false, () => t); // prettier-ignore
    const [one, two] = [await make(), await make()];
    await run(pgx.worker, go);
    const url = async (id: string) => (await w.verification(id))?.["public_check_url"];
    const old = (id: string) =>
      pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`set local session_replication_role = replica`);
        await tx.execute(sql`update verifications set created_at = now() - interval '90 days' where id = ${id}::uuid`); // prettier-ignore
      });
    await old(one.id);
    t += PUBLIC_CHECK_EXPIRE_MS - 1;
    await run(pgx.worker, go);
    expect(await url(one.id)).toBe(one.url);
    t += 1;
    await run(pgx.worker, go);
    expect(await url(one.id)).toBeNull();
    expect(await url(two.id)).toBe(two.url);
  });

  // Last: it leaves both lanes taken.
  it("what a second try cannot help is not stored twice: a claim that is over, a form not taken", async () => {
    for (const code of ["55P03", "23514"]) {
      await make();
      log.length = 0;
      const stored: string[] = [];
      const db = new Proxy(pgx.worker, {
        get: (target, key) =>
          key !== "execute"
            ? (Reflect.get(target, key) as unknown)
            : (q: Parameters<typeof target.execute>[0]) => {
                const text = JSON.stringify(q);
                if (!text.includes("record_public_check")) return target.execute(q);
                stored.push(text.includes("read_interrupted") ? "read_interrupted" : "verdict");
                return Promise.reject(Object.assign(new Error("no"), { code }));
              },
      });
      expect(await pass(() => Promise.resolve(page(`${TEXT}. ${filler}`)))(db, go)).toBe(0);
      expect(stored, code).toEqual(["verdict", "read_interrupted"]);
      expect(log).toEqual([`public check: not stored answer=page class=VerificationDbError ${code}`]); // prettier-ignore
    }
  });
});

it("a redirect the rules refuse is no host whose owner refused us", () => {
  const read: PublicPageRead = { ...trace, kind: "unread", code: "blocked_host", status: 302 };
  const record = publicCheckRecord(read, { address: "https://www.example.org/a", expected: TEXT }, new Date()); // prettier-ignore
  expect(record).toMatchObject({ verdict: "UNVERIFIABLE", code: "address_refused" });
});

it("a claim outlasts the read, the comparison and the store", () => {
  expect(PUBLIC_CHECK_LIMITS).toEqual({ timeoutMs: 10_000, maxBytes: 2_000_000 });
  expect(PUBLIC_CHECK_LEASE_SECONDS * 1000).toBeGreaterThanOrEqual(PUBLIC_CHECK_LIMITS.timeoutMs + 15_000); // prettier-ignore
});

it("stores no address, host or text of the page", () => {
  const asked = { address: "https://www.example.org/a", expected: TEXT };
  const at = new Date("2027-01-05T10:00:00Z");
  const record = publicCheckRecord(page(`${TEXT}. ${filler}`), asked, at);
  expect(JSON.stringify(record)).not.toMatch(/example|library/);
  expect(record.checkedAt).toEqual(at);
});
