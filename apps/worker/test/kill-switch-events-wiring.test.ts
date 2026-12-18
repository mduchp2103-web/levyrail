// ADR-028 §2.2 (amended 18/12): the worker process always runs the pass that writes the kill switch
// events, whatever else it is configured with (it writes only for orgs that listen).
import { expect, it, vi } from "vitest";
import { killSwitchEventsSettings } from "../src/main.js";

it("is on with no configuration, and its run is the real pass over the given database", async () => {
  const s = killSwitchEventsSettings();
  const execute = vi.fn(() => Promise.resolve({ rows: [{ worked: false }] }));
  expect(await s.run({ execute } as never, () => false)).toEqual({ calls: 0 });
  expect(execute).toHaveBeenCalledTimes(1);
});

it("the process hands that setting to the loop", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
  expect(src).toMatch(/^\s*killSwitchEvents: killSwitchEventsSettings\(\),/m);
});
