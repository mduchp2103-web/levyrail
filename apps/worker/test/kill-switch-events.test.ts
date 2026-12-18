// ADR-028 §2.2 (amended 18/12): the pass calls `store_kill_switch_events(100)` until the database
// answers false, at most KILL_SWITCH_EVENTS_MAX_CALLS times, and says an error to its caller. The
// database is replaced; the pass under test is the real one.
import type { Db } from "@levyrail/db";
import { expect, it, vi } from "vitest";
import {
  KILL_SWITCH_EVENTS_BATCH_ORGS,
  KILL_SWITCH_EVENTS_MAX_CALLS,
  storeKillSwitchEvents,
} from "../src/kill-switch-events.js";

const dbOf = (answers: (call: number) => Promise<boolean>) => {
  let n = 0;
  const execute = vi.fn(async () => {
    const worked = await answers(n++);
    return { rows: [{ worked }] };
  });
  return { db: { execute } as unknown as Db, execute };
};

it("stops at the first false: nothing claimable is zero calls that worked", async () => {
  const { db, execute } = dbOf(() => Promise.resolve(false));
  expect(await storeKillSwitchEvents(db)).toEqual({ calls: 0 });
  expect(execute).toHaveBeenCalledTimes(1);
});

it("counts the calls that worked and stops on the false after them", async () => {
  const { db, execute } = dbOf((i) => Promise.resolve(i < 3));
  expect(await storeKillSwitchEvents(db)).toEqual({ calls: 3 });
  expect(execute).toHaveBeenCalledTimes(4);
});

it("stops after the cap, so one huge change never holds the process; the next poll goes on", async () => {
  const { db, execute } = dbOf(() => Promise.resolve(true));
  expect(await storeKillSwitchEvents(db)).toEqual({ calls: KILL_SWITCH_EVENTS_MAX_CALLS });
  expect(execute).toHaveBeenCalledTimes(KILL_SWITCH_EVENTS_MAX_CALLS);
});

it("asks for the largest batch the function accepts, and names no lock", async () => {
  expect(KILL_SWITCH_EVENTS_BATCH_ORGS).toBe(100);
  const { db, execute } = dbOf(() => Promise.resolve(false));
  await storeKillSwitchEvents(db);
  const q = JSON.stringify((execute.mock.calls as unknown[][])[0]?.[0]);
  expect(q).toContain("store_kill_switch_events");
  expect(q).toContain("100");
  expect(q).not.toMatch(/kill_switch_locks|kill_switch_gates|for update/i);
});

it("an error is not swallowed: the loop says it, and the stored cursor is where the next poll starts", async () => {
  const boom = new Error("Failed query", {
    cause: Object.assign(new Error("x"), { code: "57P01" }),
  });
  const { db } = dbOf((i) => (i === 1 ? Promise.reject(boom) : Promise.resolve(true)));
  await expect(storeKillSwitchEvents(db)).rejects.toBe(boom);
});

it("makes no call once told to stop, and none after a stop that came between two calls", async () => {
  const none = dbOf(() => Promise.resolve(true));
  expect(await storeKillSwitchEvents(none.db, () => true)).toEqual({ calls: 0 });
  expect(none.execute).not.toHaveBeenCalled();
  let stopped = false;
  const { db, execute } = dbOf(() => {
    stopped = true;
    return Promise.resolve(true);
  });
  expect(await storeKillSwitchEvents(db, () => stopped)).toEqual({ calls: 1 });
  expect(execute).toHaveBeenCalledTimes(1);
});
