// F13-19: a server that answers `101 Switching Protocols` ends every bounded call as an error
// within its deadline. Node emits neither `response` nor `error` for an upgrade, and no event on a
// later abort, so a call that waited only for those never settled. A local TLS server with a test
// certificate; the host resolves through an injected lookup to loopback, a development host.
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Server, createServer } from "node:tls";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  boundedGet,
  boundedPostBytes,
  boundedPostForm,
  boundedPostJson,
  boundedPostWebhook,
} from "../src/index.js";

const HOST = "upgrade.test";
const DEADLINE = 500;

describe("F13-19: an upgrade answer ends the call within its deadline", () => {
  let server: Server;
  let cert: string;
  let port: number;

  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), "levyrail-upgrade-"));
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
    // Whatever the request, the answer is an upgrade, and then the socket stays open and silent.
    server = createServer({ cert, key }, (socket) => {
      socket.once("data", (d: Buffer) => {
        // `/hop` is first sent on to `/x`; every other path is answered with the upgrade.
        if (d.toString().startsWith("GET /hop "))
          socket.end("HTTP/1.1 302 Found\r\nLocation: /x\r\nContent-Length: 0\r\n\r\n");
        else
          socket.write(
            "HTTP/1.1 101 Switching Protocols\r\nUpgrade: x\r\nConnection: Upgrade\r\n\r\n",
          );
      });
      socket.on("error", () => undefined);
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
    timeoutMs: DEADLINE,
    ca: cert,
    lookup: () => Promise.resolve([{ address: "127.0.0.1", family: 4 }]),
  });
  const url = (path = "/x") => `https://${HOST}:${String(port)}${path}`;
  /** The call's own answer, or "pending" once its deadline and a margin have passed. */
  const settle = async <T>(call: Promise<T>): Promise<T | "pending"> => {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<"pending">((resolve) => {
      timer = setTimeout(() => {
        resolve("pending");
      }, DEADLINE * 4);
    });
    try {
      return await Promise.race([call, late]);
    } finally {
      clearTimeout(timer);
    }
  };

  // The DELETE entry runs through the same `bounded()` request. It is not called here: a guard test
  // of the API (woocommerce-store-checks) lists every file that names it and keeps that list short.
  it.each([
    ["boundedGet", () => boundedGet(url(), dev(), "application/json")],
    ["boundedPostForm", () => boundedPostForm(url(), dev(), new URLSearchParams({ a: "1" }))],
    ["boundedPostJson", () => boundedPostJson(url(), dev(), "{}")],
    [
      "boundedPostBytes",
      () => boundedPostBytes(url(), dev(), new Uint8Array([1]), "application/octet-stream", "*/*"),
    ],
  ])("%s: an error, not a hang", async (_name, call) => {
    const r = await settle(call());
    expect(r).not.toBe("pending");
    expect(r).toMatchObject({ kind: "error", error: "transport" });
  });

  it("boundedGet: an upgrade after a redirect hop is the same error", async () => {
    const r = await settle(boundedGet(url("/hop"), dev(), "application/json"));
    expect(r).not.toBe("pending");
    expect(r).toMatchObject({ kind: "error", error: "transport", redirects: [{ status: 302 }] });
  });

  it("boundedPostWebhook: an error with the request sent, not a hang", async () => {
    const o = {
      devPrivateHosts: new Set([HOST]),
      env: { LEVYRAIL_ENV: "development" },
      timeoutMs: DEADLINE,
      ca: cert,
      lookup: () => Promise.resolve([{ address: "127.0.0.1", family: 4 }]),
    };
    const r = await settle(
      boundedPostWebhook(
        `https://${HOST}/x`,
        { ...o, port },
        { id: "approval:abc", timestamp: "1797000000", signature: "v1,c2ln" },
        '{"type":"approval.requested"}',
      ),
    );
    expect(r).not.toBe("pending");
    expect(r).toMatchObject({ kind: "error", error: "connect", requestSent: true });
  });
});
