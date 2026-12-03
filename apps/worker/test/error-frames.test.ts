// Issue #237 (review of PR #678, C4 nit 1): the frames printed for a failed claim or job must
// never carry a line of the error's message, also when a line of the message looks like a frame.
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { expect, it } from "vitest";
import { errorFrames } from "../src/error-label.js";
import { createWorkerPool } from "../src/main.js";

const FRAME = /^\s+at /;

it("a message of several lines with a line shaped like a frame is not printed", () => {
  const e = new Error("first line\n    at postgres://user:secret@host/db\n    at tenant text");
  const frames = errorFrames(e);
  expect(frames).not.toMatch(/secret|tenant text/);
  expect(frames.split("\n").length).toBeGreaterThan(0);
  for (const line of frames.split("\n")) expect(line).toMatch(FRAME);
  expect(frames).toMatch(/error-frames\.test\.ts/);
});

it("a stack that does not open with this error's own message gives no frames at all", () => {
  // The message was changed after the stack was built (a library adding context).
  const changed = new Error("before\n    at secret-one");
  expect(changed.stack).toMatch(/before/);
  changed.message = "after";
  expect(errorFrames(changed)).toBe("");
  // A hand-made stack.
  const made = new Error("p");
  made.stack = "Error: other\n    at secret-two\n    at x (f.js:1:1)";
  expect(errorFrames(made)).toBe("");
  // The message also appears in a name that is not a plain class name.
  const named = new Error("x\n    at secret-three");
  named.name = "x\n    at secret-three";
  expect(errorFrames(named)).not.toMatch(/secret-three/);
});

it("a class that names itself after construction still gives its frames", () => {
  class DatabaseError extends Error {
    constructor(message: string) {
      super(message);
      this.name = "DatabaseError";
    }
  }
  const frames = errorFrames(new DatabaseError("terminating connection"));
  expect(frames).toMatch(/error-frames\.test\.ts/);
  expect(frames).not.toMatch(/terminating/);
});

it("no stack, no message, a non-error: nothing or frames only; at most `max` lines", () => {
  expect(errorFrames("text")).toBe("");
  const bare = new Error("x");
  bare.stack = undefined as unknown as string;
  expect(errorFrames(bare)).toBe("");
  const empty = new Error("");
  for (const line of errorFrames(empty).split("\n")) expect(line).toMatch(FRAME);
  expect(errorFrames(new Error("m"), 2).split("\n")).toHaveLength(2);
});

it("the pool gives up on a server that accepts and never answers, within its bound", async () => {
  const sockets: { destroy(): void }[] = [];
  const silent = createServer((s) => sockets.push(s));
  await new Promise<void>((r) => silent.listen(0, "127.0.0.1", r));
  const port = (silent.address() as AddressInfo).port;
  const pool = createWorkerPool(`postgres://u:secret@127.0.0.1:${String(port)}/db`, 200);
  const started = Date.now();
  try {
    await expect(pool.query("select 1")).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(5_000);
  } finally {
    await pool.end();
    for (const s of sockets) s.destroy();
    await new Promise((r) => silent.close(r));
  }
});
