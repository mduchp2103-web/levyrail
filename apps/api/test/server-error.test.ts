// An error of the listening server after its start (an accept with no file descriptor left) is said
// with its code and does not end the process: an `error` event with no listener would.
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { serverErrorLog } from "../src/server-error.js";

const accept = (code?: string) =>
  Object.assign(new Error("accept, with an address in it"), code === undefined ? {} : { code });

it("the listener says the code only, each time, and nothing is thrown", () => {
  const lines: string[] = [];
  const server = createServer();
  expect(() => server.emit("error", accept("EMFILE"))).toThrow();
  server.on("error", serverErrorLog({ error: (m) => lines.push(m) }));
  server.emit("error", accept("EMFILE"));
  server.emit("error", accept("EMFILE"));
  server.emit("error", accept());
  expect(lines).toEqual(["http server (EMFILE)", "http server (EMFILE)", "http server (no code)"]);
});

it("the process puts it on its server once that listens", () => {
  const main = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
  const started = main.indexOf('server.once("listening"');
  expect(started).toBeGreaterThan(0);
  expect(main.indexOf('server.on("error", serverErrorLog(logger))')).toBeGreaterThan(started);
});
