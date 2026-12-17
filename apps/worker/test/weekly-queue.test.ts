// ADR-027 §2.3 (AC-D6): one org's failing call is counted and delays no other org; the pass says
// counts only. The database is a double that answers like the two functions.
import type { Db } from "@levyrail/db";
import { expect, it } from "vitest";
import { queueWeeklyReports } from "../src/weekly-report.js";

const double = (answers: readonly unknown[]) => {
  let i = 0;
  const seen: number[] = [];
  return {
    db: {
      execute: () => {
        seen.push(i);
        const a = answers[i++];
        return a instanceof Error ? Promise.reject(a) : Promise.resolve(a);
      },
    } as unknown as Db,
    calls: () => seen.length,
  };
};

it("a failing org is counted, the next org is still queued, and nothing but counts is returned", async () => {
  const d = double([
    { rows: [{ org: "org-a" }, { org: "org-b" }, { org: "org-c" }] },
    new Error("Failed query: select queue_weekly_report('org-a') SECRET"),
    { rows: [{ n: 2 }] },
    { rows: [{ n: 1 }] },
  ]);
  const r = await queueWeeklyReports(d.db);
  expect(r).toEqual({ orgs: 3, queued: 3, failedOrgs: 1 });
  expect(d.calls()).toBe(4);
  expect(JSON.stringify(r)).not.toContain("SECRET");
});

it("no listening org: one read, nothing queued", async () => {
  const d = double([{ rows: [] }]);
  expect(await queueWeeklyReports(d.db)).toEqual({ orgs: 0, queued: 0, failedOrgs: 0 });
  expect(d.calls()).toBe(1);
});

it("a failure to list the orgs is the pass's failure (the loop says it once, by class)", async () => {
  const d = double([new Error("connection terminated")]);
  await expect(queueWeeklyReports(d.db)).rejects.toThrow("connection terminated");
});
