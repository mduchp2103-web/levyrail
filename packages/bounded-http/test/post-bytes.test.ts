// `boundedPostBytes` (ADR-035 §3.2: a DER `TimeStampReq` to a time stamp authority) against a local
// HTTPS server with a test certificate. The host resolves through an injected lookup; loopback is
// allowed only as a development host, as for every other bounded read.
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { IncomingHttpHeaders } from "node:http";
import { type Server, createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { boundedPostBytes } from "../src/index.js";

const HOST = "tsa.test";

describe("boundedPostBytes", () => {
  let server: Server;
  let cert: string;
  let port: number;
  let seen: { method: string; path: string; headers: IncomingHttpHeaders; body: Buffer }[] = [];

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
    server = createServer({ cert, key }, (req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const path = req.url ?? "/";
        seen.push({ method: req.method ?? "", path, headers: req.headers, body: Buffer.concat(chunks) }); // prettier-ignore
        if (path === "/redirect") res.writeHead(302, { location: "/tsa" }).end();
        else if (path === "/big") res.writeHead(200).end(Buffer.alloc(11, 0xff));
        else if (path === "/down") res.writeHead(503).end("busy");
        else res.writeHead(200, { "content-type": "application/timestamp-reply" }).end(Buffer.from([0x30, 0x03, 0x02, 0x01, 0x00])); // prettier-ignore
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => {
    server.close();
  });
  beforeEach(() => {
    seen = [];
  });

  /** Development settings that let the test host resolve to loopback. */
  const dev = (address = "127.0.0.1") => ({
    allowedHosts: new Set([HOST]),
    devPrivateHosts: new Set([HOST]),
    env: { LEVYRAIL_ENV: "development" },
    ca: cert,
    timeoutMs: 5_000,
    lookup: () => Promise.resolve([{ address, family: 4 }]),
  });
  const url = (path: string) => `https://${HOST}:${String(port)}${path}`;
  /** Every byte value once: zero, high bytes and the UTF-8 lead bytes must arrive unchanged. */
  const der = Uint8Array.from({ length: 256 }, (_, i) => i);
  const QUERY = "application/timestamp-query";
  const REPLY = "application/timestamp-reply";

  it("sends the bytes unchanged with its content type and accept, and returns the answer of any status", async () => {
    const r = await boundedPostBytes(url("/tsa"), dev(), der, QUERY, REPLY);
    expect(r).toMatchObject({ kind: "response", status: 200 });
    expect(r.kind === "response" ? [...r.body] : []).toEqual([0x30, 0x03, 0x02, 0x01, 0x00]);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method: "POST", path: "/tsa" });
    expect([...(seen[0]?.body ?? [])]).toEqual([...der]);
    expect(seen[0]?.headers["content-type"]).toBe(QUERY);
    expect(seen[0]?.headers.accept).toBe(REPLY);
    expect(seen[0]?.headers["content-length"]).toBe("256");

    const down = await boundedPostBytes(url("/down"), dev(), der, QUERY, REPLY);
    expect(down).toMatchObject({ kind: "response", status: 503 });
  });

  it("sends caller headers to the one URL; a redirect is refused after one request", async () => {
    const headers = { authorization: "Bearer fake-test-token", "content-type": "text/plain" };
    const r = await boundedPostBytes(url("/tsa"), { ...dev(), headers }, der, QUERY, REPLY);
    expect(r).toMatchObject({ kind: "response", status: 200 });
    expect(seen[0]?.headers.authorization).toBe("Bearer fake-test-token");
    expect(seen[0]?.headers["content-type"]).toBe(QUERY);
    seen = [];
    expect(await boundedPostBytes(url("/redirect"), { ...dev(), headers }, der, QUERY, REPLY)).toMatchObject({ kind: "error", error: "redirect_limit" }); // prettier-ignore
    expect(seen.map((x) => x.path)).toEqual(["/redirect"]);
  });

  it("refuses an answer over the size cap", async () => {
    const r = await boundedPostBytes(url("/big"), { ...dev(), maxBytes: 10 }, der, QUERY, REPLY);
    expect(r).toMatchObject({ kind: "error", error: "too_large" });
  });

  it("refuses a host off the list, a private address outside development and a metadata address, before connecting", async () => {
    const prod = {
      allowedHosts: new Set([HOST]),
      devPrivateHosts: new Set([HOST]),
      env: { LEVYRAIL_ENV: "production" },
      lookup: () => Promise.resolve([{ address: "10.0.0.7", family: 4 }]),
    };
    expect(await boundedPostBytes(url("/tsa"), prod, der, QUERY, REPLY)).toMatchObject({ kind: "error", error: "blocked_address" }); // prettier-ignore
    expect(await boundedPostBytes(url("/tsa"), dev("169.254.169.254"), der, QUERY, REPLY)).toMatchObject({ kind: "error", error: "blocked_address" }); // prettier-ignore
    const off = await boundedPostBytes(`https://other.test:${String(port)}/tsa`, dev(), der, QUERY, REPLY); // prettier-ignore
    expect(off).toMatchObject({ kind: "error", error: "blocked_host" });
    expect(seen).toEqual([]);
  });
});
