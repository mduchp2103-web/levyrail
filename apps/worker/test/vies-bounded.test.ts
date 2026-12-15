// The entry point's VIES client over the bounded reader (#1274, ADR-012 §2.4), through
// `lookupVatNumber` as the `vat.info` job calls it: a local HTTPS server with a test certificate
// stands in for VIES; its host resolves through an injected lookup (development host only).
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { type Server, createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lookupVatNumber } from "@levyrail/taxid";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { boundedViesClient } from "../src/vat.js";

const HOST = "vies.test";

describe("boundedViesClient", () => {
  let server: Server;
  let cert: string;
  let port: number;
  let seen: { path: string; type: string | undefined; body: string }[] = [];

  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), "levyrail-vies-"));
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
      let body = "";
      req.on("data", (c: Buffer) => (body += c.toString()));
      req.on("end", () => {
        const path = req.url ?? "/";
        seen.push({ path, type: req.headers["content-type"], body });
        if (path === "/redirect") res.writeHead(302, { location: "/check" }).end();
        else if (path === "/big")
          res.writeHead(200).end(`{"valid":true,"p":"${"x".repeat(70_000)}"}`);
        else if (path === "/hang")
          res.writeHead(200).write("{"); // never ends
        else if (path === "/html") res.writeHead(200).end("<html>busy</html>");
        else {
          const q = JSON.parse(body) as { countryCode: string; vatNumber: string };
          res
            .writeHead(200, { "content-type": "application/json" })
            .end(
              JSON.stringify({ valid: true, countryCode: q.countryCode, vatNumber: q.vatNumber }),
            );
        }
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

  const client = (path: string, address = "127.0.0.1") =>
    boundedViesClient({
      url: `https://${HOST}:${String(port)}${path}`,
      devPrivateHosts: new Set([HOST]),
      env: { LEVYRAIL_ENV: "development" },
      ca: cert,
      lookup: () => Promise.resolve([{ address, family: 4 }]),
    });
  const unavailable = { result: "unavailable", consultationNumber: null };

  it("asks once with a JSON body and no requester, and reads the answer", async () => {
    expect(await lookupVatNumber(client("/check"), "DE123456789")).toEqual({
      result: "valid",
      consultationNumber: null,
    });
    expect(seen).toEqual([
      {
        path: "/check",
        type: "application/json",
        body: '{"countryCode":"DE","vatNumber":"123456789"}',
      },
    ]);
  });

  it("a redirect, an oversized reply or a non-JSON page is unavailable, never valid", async () => {
    expect(await lookupVatNumber(client("/redirect"), "DE123456789")).toEqual(unavailable);
    expect(seen.map((s) => s.path)).toEqual(["/redirect"]);
    expect(await lookupVatNumber(client("/big"), "DE123456789")).toEqual(unavailable);
    expect(await lookupVatNumber(client("/html"), "DE123456789")).toEqual(unavailable);
  });

  it("a metadata or (outside development) private address is unavailable and nothing is sent", async () => {
    expect(await lookupVatNumber(client("/check", "169.254.169.254"), "DE123456789")).toEqual(
      unavailable,
    );
    const prod = boundedViesClient({
      url: `https://${HOST}:${String(port)}/check`,
      env: { LEVYRAIL_ENV: "production" },
      lookup: () => Promise.resolve([{ address: "10.0.0.7", family: 4 }]),
    });
    expect(await lookupVatNumber(prod, "DE123456789")).toEqual(unavailable);
    expect(seen).toEqual([]);
  });

  it("a VIES that never finishes is unavailable within the deadline", async () => {
    const slow = boundedViesClient({
      url: `https://${HOST}:${String(port)}/hang`,
      devPrivateHosts: new Set([HOST]),
      env: { LEVYRAIL_ENV: "development" },
      ca: cert,
      timeoutMs: 300,
      lookup: () => Promise.resolve([{ address: "127.0.0.1", family: 4 }]),
    });
    const t0 = Date.now();
    expect(await lookupVatNumber(slow, "DE123456789")).toEqual(unavailable);
    expect(Date.now() - t0).toBeLessThan(5_000);
  });
});
