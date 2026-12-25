// REAL POSTGRES: the typed wrappers of the worker's timestamp writes (ADR-035 §4, migration 0164):
// recordAnchorTimestampAttempt and settleAnchorTimestamp. The functions' own rules are tested in
// receipt-anchor-timestamps; these cases check the mapping: every parameter in its place, bytes
// and times as sent, and each refusal as AnchorRefused or AnchorDbError with its code.
import { randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type AnchorClaim,
  AnchorDbError,
  AnchorRefused,
  recordAnchorTimestampAttempt,
  settleAnchorTimestamp,
} from "../src/index.js";
import { type FreshPostgres, describePg, freshPostgres } from "./pg.js";

const failure = async (p: Promise<unknown>): Promise<unknown> => {
  try {
    await p;
  } catch (err) {
    return err;
  }
  throw new Error("the call succeeded");
};

describePg("anchor timestamp write wrappers (0164, real Postgres)", () => {
  let pgx: FreshPostgres;
  let day = 0;

  const q = <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
    pgx.adminPool.query<T>(text, values);
  /** A batch; with `builtAt`, its built_at set to that (as the owner, triggers off). */
  const batch = async (builtAt?: string) => {
    day += 1;
    const cut = new Date(Date.UTC(2025, 0, 1 + day));
    const r = await q<{ id: string }>(
      `with j as (insert into receipt_anchor_jobs (id, kind, status, run_after)
                  values (gen_random_uuid(), 'anchor_build', 'done', now()) returning id)
       insert into receipt_anchor_batches (id, period, cut_at, tree_size, root, build_job_id)
       select gen_random_uuid(), $1::date, $2, 16, $3, j.id from j returning id`,
      [new Date(cut.getTime() - 86_400_000).toISOString().slice(0, 10), cut, randomBytes(32)],
    );
    const id = r.rows[0]?.id ?? "";
    if (builtAt !== undefined) {
      const c = await pgx.adminPool.connect();
      try {
        await c.query("begin");
        await c.query("set local session_replication_role = replica");
        await c.query("update receipt_anchor_batches set built_at = $2 where id = $1", [id, builtAt]); // prettier-ignore
        await c.query("commit");
      } finally {
        c.release();
      }
    }
    return id;
  };
  /** A `size`-byte token holding batch `b`'s imprint, sha256 of its root (read as the owner). */
  const tokenFor = async (b: string, size: number): Promise<Buffer> => {
    const r = await q<{ i: Buffer }>("select sha256(root) as i from receipt_anchor_batches where id = $1", [b]); // prettier-ignore
    const token = randomBytes(size);
    r.rows[0]?.i.copy(token, size - 32);
    return token;
  };
  /** Batch `b`'s attempts recorded at `at` (the owner, triggers off): a past gen_time in its window. */
  const requestedAt = async (b: string, at: string) => {
    const c = await pgx.adminPool.connect();
    try {
      await c.query("begin");
      await c.query("set local session_replication_role = replica");
      await c.query("update receipt_anchor_timestamps set requested_at = $2 where batch_id = $1", [b, at]); // prettier-ignore
      await c.query("commit");
    } finally {
      c.release();
    }
  };
  const claimed = async (b: string): Promise<AnchorClaim> => {
    const token = randomUUID();
    const r = await q<{ id: string }>(
      `insert into receipt_anchor_jobs (id, kind, batch_id, status, run_after, lease_until, claim_token, claims)
       values (gen_random_uuid(), 'anchor_timestamp', $1, 'claimed', now(), now() + interval '10 minutes', $2, 1)
       returning id`,
      [b, token],
    );
    return { jobId: r.rows[0]?.id ?? "", claimToken: token };
  };
  const reclaim = async (c: AnchorClaim): Promise<AnchorClaim> => {
    const token = randomUUID();
    await q(
      "update receipt_anchor_jobs set status = 'claimed', claim_token = $2, lease_until = now() + interval '10 minutes' where id = $1",
      [c.jobId, token],
    );
    return { jobId: c.jobId, claimToken: token };
  };

  beforeAll(async () => {
    pgx = await freshPostgres();
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("an attempt and a stamped settle: the nonce, the token, gen_time and tsa stored as sent", async () => {
    const b = await batch();
    const c = await claimed(b);
    const nonce = randomBytes(8);
    expect(await recordAnchorTimestampAttempt(pgx.worker, c, nonce)).toBe(1);
    // A lost reply: the same job and nonce again get the same attempt.
    expect(await recordAnchorTimestampAttempt(pgx.worker, c, nonce)).toBe(1);
    const token = await tokenFor(b, 900);
    // A minute from now, to the second, then six fraction digits.
    const second = new Date(Date.now() + 60_000).toISOString().slice(0, 19);
    const genTime = `${second}.678912Z`;
    const tsa = "CN=Example TSA,O=Example\\2C Inc,C=EU";
    // Another batch's token is bad input: AnchorDbError 23514, nothing stored.
    const foreign = await failure(settleAnchorTimestamp(pgx.worker, c, 1, { outcome: "stamped", token: await tokenFor(await batch(), 900), genTime, tsa })); // prettier-ignore
    expect([foreign instanceof AnchorDbError, (foreign as AnchorDbError).code]).toEqual([true, "23514"]); // prettier-ignore
    expect(await settleAnchorTimestamp(pgx.worker, c, 1, { outcome: "stamped", token, genTime, tsa })).toBe("stamped"); // prettier-ignore
    const [r] = (
      await q<{ nonce: Buffer; token: Buffer; gen: string; tsa: string; outcome: string }>(
        `select nonce, token, to_json(gen_time) #>> '{}' as gen, tsa, outcome
           from receipt_anchor_timestamps where batch_id = $1`,
        [b],
      )
    ).rows;
    expect(r?.nonce.equals(nonce)).toBe(true);
    expect(r?.token.equals(token)).toBe(true);
    // Every digit of the token's genTime, microseconds included (a Date would keep milliseconds).
    expect(r?.gen).toBe(`${second}.678912+00:00`);
    expect([r?.tsa, r?.outcome]).toEqual([tsa, "stamped"]);
    const again = await failure(recordAnchorTimestampAttempt(pgx.worker, await claimed(b), randomBytes(8))); // prettier-ignore
    expect(again).toBeInstanceOf(AnchorRefused);
    expect((again as AnchorRefused).refusal).toBe("anchor_timestamp_stamped");
  });

  it("genTime keeps its microseconds (§3.3 6): .0004 against a built_at of .0009 is refused, the whole second passes", async () => {
    const built = "2026-12-24T00:16:30.0009Z";
    // A fraction before built_at: refused, nothing stored; cut to milliseconds it would read as
    // .000, "no fraction", and pass against the whole second.
    let b = await batch(built);
    let c = await claimed(b);
    expect(await recordAnchorTimestampAttempt(pgx.worker, c, randomBytes(8))).toBe(1);
    await requestedAt(b, built);
    const early = await failure(settleAnchorTimestamp(pgx.worker, c, 1, { outcome: "stamped", token: await tokenFor(b, 40), genTime: "2026-12-24T00:16:30.0004Z", tsa: "CN=x" })); // prettier-ignore
    expect(early).toBeInstanceOf(AnchorRefused);
    expect((early as AnchorRefused).refusal).toBe("anchor_timestamp_time_out_of_range");
    expect((await q("select 1 from receipt_anchor_timestamps where batch_id = $1 and outcome is null", [b])).rowCount).toBe(1); // prettier-ignore
    // The exact second, no fraction: compared to the second, it passes and is stored as sent.
    b = await batch(built);
    c = await claimed(b);
    expect(await recordAnchorTimestampAttempt(pgx.worker, c, randomBytes(8))).toBe(1);
    await requestedAt(b, built);
    expect(await settleAnchorTimestamp(pgx.worker, c, 1, { outcome: "stamped", token: await tokenFor(b, 40), genTime: "2026-12-24T00:16:30Z", tsa: "CN=x" })).toBe("stamped"); // prettier-ignore
    const [r] = (await q<{ gen: string }>("select to_json(gen_time) #>> '{}' as gen from receipt_anchor_timestamps where batch_id = $1", [b])).rows; // prettier-ignore
    expect(r?.gen).toBe("2026-12-24T00:16:30+00:00");
  });

  it("rejected and unknown with their reasons; the refusals by name; bad input and a lost claim by code", async () => {
    const b = await batch();
    let c = await claimed(b);
    expect(await recordAnchorTimestampAttempt(pgx.worker, c, randomBytes(8))).toBe(1);
    const open = await failure(recordAnchorTimestampAttempt(pgx.worker, c, randomBytes(8)));
    expect((open as AnchorRefused).refusal).toBe("anchor_timestamp_open");
    expect((open as AnchorRefused).attempt).toBe(1);
    for (const genTime of [
      "2099-01-02T03:04:05.1234567Z",
      "2099-01-02T03:04:05.123456789Z",
      "2099-01-02T03:04:05.Z",
      "2099-01-02T03:04:05+00:00",
      "2099-01-02 03:04:05Z",
      "2099-02-30T03:04:05Z",
      "2099-01-02T24:00:00Z",
      "2099-01-02T23:59:60Z",
      "infinity",
      "",
    ])
      // prettier-ignore
      await expect(
        settleAnchorTimestamp(pgx.worker, c, 1, { outcome: "stamped", token: randomBytes(9), genTime, tsa: "CN=x" }), // prettier-ignore
      ).rejects.toThrow(TypeError);
    await expect(
      settleAnchorTimestamp(pgx.worker, c, 1, { outcome: "stamped", token: randomBytes(9), genTime: new Date() as never, tsa: "CN=x" }), // prettier-ignore
    ).rejects.toThrow(TypeError);
    const other = await failure(settleAnchorTimestamp(pgx.worker, await claimed(b), 1, { outcome: "unknown", reason: "timeout" })); // prettier-ignore
    expect((other as AnchorRefused).refusal).toBe("anchor_timestamp_not_yours");
    expect((other as AnchorRefused).attempt).toBeUndefined();
    const bad = await failure(settleAnchorTimestamp(pgx.worker, c, 1, { outcome: "unknown", reason: "bad_eku" } as never)); // prettier-ignore
    expect(bad).toBeInstanceOf(AnchorDbError);
    expect((bad as AnchorDbError).code).toBe("23514");
    const lost = await failure(settleAnchorTimestamp(pgx.worker, { ...c, claimToken: randomUUID() }, 1, { outcome: "unknown", reason: "timeout" })); // prettier-ignore
    expect((lost as AnchorDbError).code).toBe("55P03");
    await expect(recordAnchorTimestampAttempt(pgx.worker, c, randomBytes(7))).rejects.toThrow(TypeError); // prettier-ignore
    for (let n = 1; n <= 5; n++) {
      if (n > 1) expect(await recordAnchorTimestampAttempt(pgx.worker, c, randomBytes(8))).toBe(n);
      const o = n % 2 === 1 ? ({ outcome: "rejected", reason: "untrusted_tsa" } as const) : ({ outcome: "unknown", reason: "network" } as const); // prettier-ignore
      expect(await settleAnchorTimestamp(pgx.worker, c, n, o)).toBe(n < 5 ? "pending" : "failed");
      if (n < 5) c = await reclaim(c);
    }
    const done = await failure(recordAnchorTimestampAttempt(pgx.worker, await claimed(b), randomBytes(8))); // prettier-ignore
    expect((done as AnchorRefused).refusal).toBe("anchor_timestamp_series_done");
    const reasons = (await q<{ reason: string }>("select reason from receipt_anchor_timestamps where batch_id = $1 order by attempt", [b])).rows; // prettier-ignore
    expect(reasons.map((x) => x.reason)).toEqual(["untrusted_tsa", "network", "untrusted_tsa", "network", "untrusted_tsa"]); // prettier-ignore
  });
});
