// REAL POSTGRES, ADR-038 §2.3 (R7-C7-T3, R7-C7-T4 of the test review of 28/12). Two guard lines of
// `POST /public/checks` that no other test named: the daily count per address, and the action name the
// route gives the human check. What is proved: an address that asked the hourly cap four times over (the
// hourly counter is emptied between rounds, which is what the passing of an hour does) is told `429` on
// the next ask of the day with a `Retry-After`, another address is not affected, and nothing is stored
// for the refused ask; the route asks the human check with the action `public_check` and the address
// of the asker, once, and with no other action.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { PUBLIC_CHECK_ORG } from "@levyrail/db";
import {
  describePg,
  freshPostgres,
  queryRows,
  type FreshPostgres,
} from "../../../packages/db/test/pg.js";
import { type HumanCheck, fakeHumanCheck } from "../src/auth/human-check.js";
import { createApp } from "../src/index.js";
import {
  CHECK_ASK_PER_DAY,
  CHECK_ASK_PER_HOUR,
  PUBLIC_CHECK_HUMAN_CHECK_ACTION,
} from "../src/routes/public-checks.js";
import { PEPPER } from "./actions-harness.js";

const HASH_KEY = "k".repeat(40);
const TOKEN = "fake-human-token";

describePg("the limits and the action name of a public check ask (ADR-038, real Postgres)", () => {
  let pgx: FreshPostgres;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
  });
  afterAll(async () => {
    await pgx.close();
  });

  const world = (humanCheck: HumanCheck) => {
    const app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      publicChecks: {
        db: pgx.app,
        enabled: true,
        humanCheck,
        appOrigin: null,
        ipHashKey: HASH_KEY,
        socketAddress: (c) => c.req.header("x-test-ip"),
        waitMs: 0,
        pollMs: 5,
        logger: { error: () => undefined },
      },
    });
    // Every ask is about a host of its own: the per-domain count is not what these cases are about.
    const ask = async (ip: string) => {
      n += 1;
      const res = await app.request("/public/checks", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-test-ip": ip },
        body: JSON.stringify({
          url: `https://site${String(n)}.org/page`,
          contains: `The library is open today ${String(n)}`,
          turnstile_token: TOKEN,
        }),
      });
      await res.text();
      return res;
    };
    return { ask };
  };

  const checksIn = async () =>
    Number(
      (
        await queryRows<Record<string, unknown>>(
          pgx.admin,
          sql`select count(*)::int as n from verifications where org_id = ${PUBLIC_CHECK_ORG}::uuid`,
        )
      )[0]?.["n"],
    );

  it("the daily count: an address that used its hours is told 429 for the rest of the day, another is not", async () => {
    const w = world(fakeHumanCheck());
    const ip = "198.51.100.77";
    const rounds = CHECK_ASK_PER_DAY / CHECK_ASK_PER_HOUR;
    for (let r = 0; r < rounds; r += 1) {
      // The passing of an hour: the hourly counters of this test are gone, the day's are not.
      await pgx.admin.execute(
        sql`delete from rate_limit_buckets where bucket like 'check_ask_h:%'`,
      );
      for (let i = 0; i < CHECK_ASK_PER_HOUR; i += 1) expect((await w.ask(ip)).status).toBe(202);
    }
    const stored = await checksIn();
    await pgx.admin.execute(sql`delete from rate_limit_buckets where bucket like 'check_ask_h:%'`);
    // The hourly count is fresh, the daily one is spent: this is the line that the day's cap is.
    const refused = await w.ask(ip);
    expect(refused.status).toBe(429);
    const wait = Number(refused.headers.get("retry-after"));
    expect(wait).toBeGreaterThanOrEqual(1);
    expect(wait).toBeLessThanOrEqual(24 * 3600);
    expect(refused.headers.get("cache-control")).toContain("no-store");
    expect(await checksIn()).toBe(stored);
    // Another address is its own count.
    expect((await w.ask("198.51.100.78")).status).toBe(202);
  });

  it("the human check is asked with the action public_check and the address of the asker, once per ask", async () => {
    const seen: { token: string; ip: string; action: string | undefined }[] = [];
    const recording: HumanCheck = {
      verify: (token, ip, action) => {
        seen.push({ token, ip, action });
        return Promise.resolve(true);
      },
    };
    const w = world(recording);
    expect((await w.ask("198.51.100.90")).status).toBe(202);
    expect(PUBLIC_CHECK_HUMAN_CHECK_ACTION).toBe("public_check");
    expect(seen).toEqual([
      { token: TOKEN, ip: "198.51.100.90", action: PUBLIC_CHECK_HUMAN_CHECK_ACTION },
    ]);
  });
});
