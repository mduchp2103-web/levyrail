// `boundedDelete` (ADR-011c §2 item 5: the refused-write probe of a WooCommerce key) against a local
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
import { boundedDelete, boundedGet } from "../src/index.js";

const HOST = "store.test";

describe("boundedDelete", () => {
  let server: Server;
  let cert: string;
  let port: number;
  let seen: { method: string; path: string; headers: IncomingHttpHeaders; body: string }[] = [];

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
      let body = "";
      req.on("data", (c: Buffer) => (body += c.toString()));
      req.on("end", () => {
        const path = req.url ?? "/";
        seen.push({ method: req.method ?? "", path, headers: req.headers, body });
        if (path === "/redirect") res.writeHead(302, { location: "/other" }).end();
        else if (path === "/big") res.writeHead(401).end("x".repeat(11));
        else if (path === "/denied")
          res
            .writeHead(401, { "content-type": "application/json" })
            .end('{"code":"woocommerce_rest_authentication_error"}');
        else
          res.writeHead(404, { "content-type": "application/json" }).end('{"code":"invalid_id"}');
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
  const basic = { authorization: "Basic dGVzdDp0ZXN0" };

  it("sends one DELETE with no body and the caller's header, and returns the answer of any status", async () => {
    const r = await boundedDelete(url("/denied"), { ...dev(), headers: basic });
    expect(r).toMatchObject({ kind: "response", status: 401 });
    expect(r.kind === "response" ? r.body.toString() : "").toBe(
      '{"code":"woocommerce_rest_authentication_error"}',
    );
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method: "DELETE", path: "/denied", body: "" });
    expect(seen[0]?.headers.authorization).toBe(basic.authorization);
    expect(seen[0]?.headers.accept).toBe("application/json");
    // No body means no content type.
    expect(seen[0]?.headers["content-type"]).toBeUndefined();

    const missing = await boundedDelete(url("/products/0"), { ...dev(), headers: basic });
    expect(missing).toMatchObject({ kind: "response", status: 404 });
    expect(missing.kind === "response" ? missing.body.toString() : "").toBe(
      '{"code":"invalid_id"}',
    );
  });

  it("never follows a redirect, so the header reaches one URL only", async () => {
    const r = await boundedDelete(url("/redirect"), {
      ...dev(),
      headers: basic,
      // A caller cannot ask for a redirect: the option is not part of the signature, and a stray
      // value from untyped code changes nothing.
      ...({ maxRedirects: 3 } as object),
    });
    expect(r).toMatchObject({ kind: "error", error: "redirect_limit" });
    expect(seen.map((s) => s.path)).toEqual(["/redirect"]);
  });

  it("refuses a host that is not allowed, http, and a private or metadata address, before connecting", async () => {
    expect(
      await boundedDelete(`https://other.test:${String(port)}/x`, { ...dev(), headers: basic }),
    ).toMatchObject({ kind: "error", error: "blocked_host" });
    expect(
      await boundedDelete(`http://${HOST}:${String(port)}/x`, { ...dev(), headers: basic }),
    ).toMatchObject({ kind: "error", error: "blocked_host" });
    const prod = {
      allowedHosts: new Set([HOST]),
      devPrivateHosts: new Set([HOST]),
      env: { LEVYRAIL_ENV: "production" },
      headers: basic,
      lookup: () => Promise.resolve([{ address: "10.0.0.7", family: 4 }]),
    };
    expect(await boundedDelete(url("/x"), prod)).toMatchObject({
      kind: "error",
      error: "blocked_address",
    });
    expect(
      await boundedDelete(url("/x"), { ...dev("169.254.169.254"), headers: basic }),
    ).toMatchObject({
      kind: "error",
      error: "blocked_address",
    });
    expect(seen).toEqual([]);
  });

  it("refuses a reply over the size cap", async () => {
    const r = await boundedDelete(url("/big"), { ...dev(), headers: basic, maxBytes: 10 });
    expect(r).toMatchObject({ kind: "error", error: "too_large" });
    const ok = await boundedDelete(url("/big"), { ...dev(), headers: basic, maxBytes: 11 });
    expect(ok).toMatchObject({ kind: "response", status: 401 });
  });

  it("leaves a GET as it was: a final answer outside 200-299 is an http_error with no body read", async () => {
    const r = await boundedGet(url("/denied"), dev(), "application/json");
    expect(r).toMatchObject({ kind: "error", error: "http_error", status: 401 });
    expect(seen[0]?.method).toBe("GET");
  });
});
