// F14-13: a body that ends when the connection closes (no `Content-Length`, not chunked) and is cut
// by the read's own deadline is no whole body. The abort closes the connection, so Node reports a
// normal end; the read must still answer `timeout`, as it does with a length or chunks. A local TLS
// server writes the raw response; the host resolves through an injected lookup to loopback.
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Server, createServer } from "node:tls";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { boundedGet } from "../src/index.js";

const HOST = "slow.test";
const LATER_MS = 900;
const DEADLINE_MS = 500;

/** The head of each answer, by path; the rest of the body follows `LATER_MS` later. */
const HEADS: Record<string, string> = {
  "/close": "HTTP/1.1 200 OK\r\nConnection: close\r\n\r\nfirst",
  "/length": "HTTP/1.1 200 OK\r\nContent-Length: 9\r\nConnection: close\r\n\r\nfirst",
  "/chunked":
    "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n5\r\nfirst\r\n",
};
const TAILS: Record<string, string> = {
  "/close": "rest",
  "/length": "rest",
  "/chunked": "4\r\nrest\r\n0\r\n\r\n",
};

describe("boundedGet: a body cut by the deadline (F14-13)", () => {
  let server: Server;
  let cert: string;
  let port: number;

  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), "levyrail-bounded-"));
    let key: string;
    try {
      execFileSync(
        "openssl",
        [
          "req",
          "-x509",
          "-newkey",
          "rsa:2048",
          "-nodes",
          "-days",
          "1",
          "-subj",
          "/CN=levyrail-test",
          "-addext",
          `subjectAltName=DNS:${HOST}`,
          "-keyout",
          join(dir, "key.pem"),
          "-out",
          join(dir, "cert.pem"),
        ],
        { stdio: "ignore" },
      );
      cert = readFileSync(join(dir, "cert.pem"), "utf8");
      key = readFileSync(join(dir, "key.pem"), "utf8");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    server = createServer({ cert, key }, (socket: Socket) => {
      socket.on("error", () => undefined);
      socket.once("data", (d: Buffer) => {
        const path = /^GET (\S+) /.exec(d.toString())?.[1] ?? "/";
        const slow = path.endsWith("/slow");
        const kind = path.replace(/\/slow$/, "");
        socket.write(HEADS[kind] ?? HEADS["/close"] ?? "");
        const tail = TAILS[kind] ?? "";
        if (!slow) {
          socket.end(tail);
          return;
        }
        const t = setTimeout(() => socket.end(tail), LATER_MS);
        socket.on("close", () => {
          clearTimeout(t);
        });
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    port = (server.address() as AddressInfo).port;
  });
  afterAll(async () => {
    server.close();
    await once(server, "close");
  });

  const dev = () => ({
    allowedHosts: new Set([HOST]),
    devPrivateHosts: new Set([HOST]),
    env: { LEVYRAIL_ENV: "development" },
    ca: cert,
    timeoutMs: DEADLINE_MS,
    lookup: () => Promise.resolve([{ address: "127.0.0.1", family: 4 }]),
  });
  const url = (path: string) => `https://${HOST}:${String(port)}${path}`;

  it.each(["/close", "/length", "/chunked"])(
    "%s: a body still coming at the deadline is a timeout, never a response",
    async (kind) => {
      const r = await boundedGet(url(`${kind}/slow`), dev(), "text/html");
      expect(r).toMatchObject({ kind: "error", error: "timeout" });
    },
  );

  it.each(["/close", "/length", "/chunked"])(
    "%s: a body whole before the deadline is the response (control)",
    async (kind) => {
      const r = await boundedGet(url(kind), dev(), "text/html");
      expect(r).toMatchObject({ kind: "response", status: 200 });
      expect(r.kind === "response" ? r.body.toString() : "").toBe("firstrest");
    },
  );
});
