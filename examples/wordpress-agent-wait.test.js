import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { failedMessage, interruptedMessage, onInterrupt } from "./wordpress-agent/run.js";

const ID = "01a2a37d-393d-7fd1-b564-da73982c6658";

it("WordPress wait: what Ctrl+C says is one sentence and names WordPress and the state of the action", () => {
  for (const phase of ["proposing", "waiting", "handed", "writing", "checking"]) {
    const out = interruptedMessage(phase, ID);
    expect(out, phase).not.toContain("\n");
    expect(out, phase).not.toMatch(/Notion/);
  }
  expect(interruptedMessage("waiting", ID)).toMatch(/nothing was written to WordPress/);
  expect(interruptedMessage("waiting", ID)).toMatch(/pending until it expires/);
  const handed = interruptedMessage("handed", ID);
  expect(handed).toMatch(/nothing was written to WordPress/);
  expect(handed).toMatch(/UNKNOWN/);
  expect(handed).not.toMatch(/not started/);
  expect(interruptedMessage("proposing", undefined)).toMatch(/may or may not have reached/);
  expect(interruptedMessage("writing", ID)).toBe(
    "Writing to WordPress now: wait a moment for it to finish.",
  );
  expect(interruptedMessage("checking", ID)).toContain(`/actions/${ID}`);
});

it("WordPress wait: a wait that ran out says three minutes and what the action is left as", () => {
  const out = failedMessage(new Error("Action did not become authorized (PENDING)"), ID);
  expect(out).toMatch(/3 minutes/);
  expect(out).toContain(ID);
  expect(out).toMatch(/pending until it expires/);
  expect(out).toMatch(/nothing was written to WordPress/);
  expect(failedMessage(new Error("WordPress returned 500"), ID)).toBe("WordPress returned 500");
  expect(failedMessage(new Error("Action did not become authorized (REJECTED)"), ID)).toBe(
    "Action did not become authorized (REJECTED)",
  );
});

it("WordPress wait: Ctrl+C stops the script, except while the write is in flight", () => {
  const proc = Object.assign(new EventEmitter(), { exit: vi.fn() });
  const say = vi.fn();
  const state = { phase: "handed", id: ID };
  onInterrupt(proc, state, say);
  proc.emit("SIGINT");
  expect(say).toHaveBeenCalledTimes(1);
  expect(say.mock.calls[0][0]).toBe(`${interruptedMessage("handed", ID)}\n`);
  expect(proc.exit).toHaveBeenCalledWith(130);
  proc.exit.mockClear();
  state.phase = "writing";
  proc.emit("SIGINT");
  expect(say).toHaveBeenCalledTimes(2);
  expect(proc.exit).not.toHaveBeenCalled(); // the publish finishes and is reported
});
