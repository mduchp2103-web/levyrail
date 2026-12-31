// F16-9: a signing job that waited behind one slower than the whole lease cannot be given back any
// more, and the database counts a lapse for it although it never ran. The pass reports that.
import type { ClaimedSignJob, Db } from "@levyrail/db";
import { describe, expect, it } from "vitest";
import { runJwsSignPass } from "../src/jws-sign-job.js";
import type { SigningDeps } from "../src/receipt-sign-job.js";

/** The pass itself reads only whether signing is on. */
const signing = { gate: { on: true } } as unknown as SigningDeps;
const START = Date.parse("2026-12-31T12:00:00.000Z");
/** Two jobs of two organizations, claimed together for 60 seconds. */
const jobs = (["a", "b"] as const).map((k): ClaimedSignJob => ({
  jobId: `job-${k}`,
  claimToken: `secret-${k}`,
  leaseUntil: new Date(START + 60_000),
  claims: 1,
  orgId: `org-${k}`,
}));

/** The first job takes `slowMs`; the database gives a job back only while its lease lasts. */
async function pass(slowMs: number) {
  let now = START;
  const ran: string[] = [];
  const given: string[] = [];
  const errors: string[] = [];
  const claimed = await runJwsSignPass(
    { db: null as unknown as Db, signing, now: () => new Date(now) },
    () => Promise.resolve(jobs),
    (_db, _signing, job) => {
      ran.push(job.jobId);
      now += slowMs;
      return Promise.resolve();
    },
    (_db, job) => {
      given.push(job.jobId);
      return Promise.resolve(now < job.leaseUntil.getTime());
    },
    60,
    10,
    (e) => errors.push(String(e)),
  );
  return { claimed, ran, given, errors };
}

describe("a signing job that was not started and could not be given back", () => {
  it("is reported by name and id, never by its claim token", async () => {
    const r = await pass(61_000);
    expect(r).toMatchObject({ claimed: 2, ran: ["job-a"], given: ["job-b"] });
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]).toMatch(/^ReleaseRefusedError: .*job-b/);
    expect(r.errors[0]).not.toContain("secret-b");
  });

  it("is not reported when the database took it back", async () => {
    expect(await pass(31_000)).toEqual({
      claimed: 2,
      ran: ["job-a"],
      given: ["job-b"],
      errors: [],
    });
  });
});
