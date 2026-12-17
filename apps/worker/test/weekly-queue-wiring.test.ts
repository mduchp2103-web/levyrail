// ADR-027 §2.3, §2.5: the weekly queue pass runs only in a process that can send the e-mail.
import { afterEach, expect, it, vi } from "vitest";
import { weeklyQueueSettings } from "../src/main.js";

afterEach(() => {
  vi.restoreAllMocks();
});

it("is off, with one fixed line, when the process has no e-mail sender", () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
  expect(weeklyQueueSettings({ emailSender: null })).toBeUndefined();
  expect(weeklyQueueSettings({})).toBeUndefined();
  expect(log).toHaveBeenCalledTimes(2);
  expect(log).toHaveBeenCalledWith("worker weekly report: off (no e-mail sender is configured)");
});

it("runs the queue pass when an e-mail sender is configured", () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const s = weeklyQueueSettings({
    emailSender: {
      apiKey: "re_abcdefghijklmnop1234",
      from: "a@b.example",
      appOrigin: "https://x.example",
    },
  });
  expect(typeof s?.run).toBe("function");
  expect(log).not.toHaveBeenCalled();
});
