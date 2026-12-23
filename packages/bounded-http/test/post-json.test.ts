// `boundedPostJson` (ADR-012 §2.4: the VIES question of the `vat.info` job) against a local HTTPS
// server with a test certificate. The host resolves through an injected lookup; loopback is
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
import { boundedPostForm, boundedPostJson } from "../src/index.js";

const HOST = "vies.test";

describe("boundedPostJson", () => {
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
        if (path === "/redirect") res.writeHead(302, { location: "/check" }).end();
        else if (path === "/big") res.writeHead(200).end("x".repeat(11));
        else if (path === "/down") res.writeHead(503).end('{"error":"busy"}');
        else res.writeHead(200, { "content-type": "application/json" }).end('{"valid":true}');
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
  const json = '{"countryCode":"DE","vatNumber":"123456789"}';

  it("sends the body as JSON and returns the answer of any status", async () => {
    const r = await boundedPostJson(url("/check"), dev(), json);
    expect(r).toMatchObject({ kind: "response", status: 200 });
    expect(r.kind === "response" ? r.body.toString() : "").toBe('{"valid":true}');
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method: "POST", path: "/check", body: json });
    expect(seen[0]?.headers["content-type"]).toBe("application/json");
    expect(seen[0]?.headers.accept).toBe("application/json");

    const down = await boundedPostJson(url("/down"), dev(), json);
    expect(down).toMatchObject({ kind: "response", status: 503 });
  });

  it("sends caller headers to the one URL; accept and content-type stay its own (ADR-023a §4)", async () => {
    const headers = { authorization: "Bearer fake-test-token", "x-wallet-auth": "fake", "content-type": "text/plain" }; // prettier-ignore
    const r = await boundedPostJson(url("/check"), { ...dev(), headers }, json);
    expect(r).toMatchObject({ kind: "response", status: 200 });
    expect(seen[0]?.headers.authorization).toBe("Bearer fake-test-token");
    expect(seen[0]?.headers["x-wallet-auth"]).toBe("fake");
    expect(seen[0]?.headers["content-type"]).toBe("application/json");
    // a redirect is refused with the credential sent once, to the first URL only
    seen = [];
    expect(await boundedPostJson(url("/redirect"), { ...dev(), headers }, json)).toMatchObject({ kind: "error", error: "redirect_limit" }); // prettier-ignore
    expect(seen.map((x) => x.path)).toEqual(["/redirect"]);
  });

  it("refuses a redirect without a second request", async () => {
    const r = await boundedPostJson(url("/redirect"), dev(), json);
    expect(r).toMatchObject({ kind: "error", error: "redirect_limit" });
    expect(seen.map((s) => s.path)).toEqual(["/redirect"]);
  });

  it("refuses a private address outside development and a metadata address always, before connecting", async () => {
    const prod = {
      allowedHosts: new Set([HOST]),
      devPrivateHosts: new Set([HOST]),
      env: { LEVYRAIL_ENV: "production" },
      lookup: () => Promise.resolve([{ address: "10.0.0.7", family: 4 }]),
    };
    expect(await boundedPostJson(url("/check"), prod, json)).toMatchObject({
      kind: "error",
      error: "blocked_address",
    });
    expect(await boundedPostJson(url("/check"), dev("169.254.169.254"), json)).toMatchObject({
      kind: "error",
      error: "blocked_address",
    });
    expect(seen).toEqual([]);
  });

  it("refuses a reply over the size cap", async () => {
    const r = await boundedPostJson(url("/big"), { ...dev(), maxBytes: 10 }, json);
    expect(r).toMatchObject({ kind: "error", error: "too_large" });
    const ok = await boundedPostJson(url("/big"), { ...dev(), maxBytes: 11 }, json);
    expect(ok).toMatchObject({ kind: "response", status: 200 });
  });

  it("leaves the form post as it was", async () => {
    await boundedPostForm(url("/check"), dev(), new URLSearchParams({ a: "1" }));
    expect(seen[0]?.headers["content-type"]).toBe("application/x-www-form-urlencoded");
    expect(seen[0]?.body).toBe("a=1");
  });
});
