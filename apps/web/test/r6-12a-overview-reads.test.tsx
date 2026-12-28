// R6-12a (C12, round 6, high): a person approving from the Overview hit the 60-a-minute session
// limit within seconds. The Overview's figures cost 10 requests on every visit, 7 of them the 7-day
// line, one closed day each. Through the session cache, a closed day is asked once in ten minutes,
// today's window and the budget once in half a minute, the two counts as any page read; a return
// six seconds later asks only the two counts. Each session has its own cache, so a second
// workspace asks for everything again (hard rule 2). Two workspaces.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { OverviewStats, type OverviewStatsApi } from "../src/OverviewStats.js";
import { ReadCache, ReadCacheProvider } from "../src/read-cache.js";

afterEach(cleanup);

const NOW = new Date("2026-12-28T10:00:00Z");

function counting(org: string) {
  const asked: string[] = [];
  const api = {
    verifiedRates: (w: { since: Date }) => {
      asked.push(`rates:${w.since.toISOString()}`);
      return Promise.resolve({ window: { since: "", until: "" }, agents: [] });
    },
    listActions: (q: Record<string, unknown>) => {
      asked.push(`list:${JSON.stringify(q)}`);
      return Promise.resolve({ data: [], next_cursor: null });
    },
    getBudget: () => {
      asked.push(`budget:${org}`);
      return Promise.reject(new Error("down"));
    },
  } as unknown as OverviewStatsApi;
  return { api, asked };
}

async function visit(cache: ReadCache, api: OverviewStatsApi) {
  render(
    <ReadCacheProvider cache={cache}>
      <OverviewStats api={api} now={() => NOW} />
    </ReadCacheProvider>,
  );
  await screen.findAllByText("0 waiting", { exact: false }).catch(() => undefined);
  await new Promise((r) => setTimeout(r, 20));
  cleanup();
}

describe.each(["a", "b"])("the Overview's figures (org %s)", (org) => {
  it("a return six seconds later asks only the two counts", async () => {
    let clock = NOW.getTime();
    const cache = new ReadCache(() => clock);
    const { api, asked } = counting(org);
    await visit(cache, api);
    expect(asked.filter((a) => a.startsWith("rates:"))).toHaveLength(7);
    expect(asked).toHaveLength(10);

    asked.length = 0;
    clock += 6_000;
    await visit(cache, api);
    // The failed budget read is asked again (a failure is never kept as an answer).
    expect(asked.filter((a) => !a.startsWith("budget:"))).toEqual([
      'list:{"authorization_status":"PENDING","limit":50}',
      'list:{"execution_status":"UNKNOWN","limit":50}',
    ]);
  });

  it("another session's cache asks for everything again", async () => {
    const one = counting(org);
    await visit(new ReadCache(), one.api);
    const other = counting(`${org}-other`);
    await visit(new ReadCache(), other.api);
    expect(other.asked).toHaveLength(10);
  });
});
