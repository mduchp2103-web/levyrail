// `boundedPostWebhook` (ADR-028 §2.5a: the sender of outbound webhooks) against a local HTTPS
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
import { type WebhookPostOptions, boundedPostWebhook } from "../src/index.js";

const HOST = "hooks.test";

describe("boundedPostWebhook", () => {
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
        if (path === "/redirect") res.writeHead(302, { location: "/ok" }).end();
        else if (path === "/big") res.writeHead(200).end("x".repeat(200_000));
        else if (path === "/busy") res.writeHead(503, { "retry-after": "120" }).end("busy");
        else if (path === "/limit")
          res.writeHead(429, { "retry-after": "Wed, 21 Oct 2026 07:28:00 GMT" }).end();
        else if (path === "/boom") res.writeHead(500).end("secret-internal-trace");
        else if (path === "/silent")
          return; // never answers: the request has left
        else if (path === "/cut")
          req.socket.destroy(); // the connection ends after the request
        else if (path === "/cut-after-status") {
          res.writeHead(200, { "content-length": "100" });
          res.write("par");
          setTimeout(() => res.destroy(), 20); // the body is cut after the status line
        } else res.writeHead(200, { "content-type": "application/json" }).end("{}");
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

  /** Development settings that let the test host resolve to loopback and use the test port. */
  const devNoCa = (address = "127.0.0.1") => ({
    devPrivateHosts: new Set([HOST]),
    env: { LEVYRAIL_ENV: "development" },
    port,
    timeoutMs: 5_000,
    lookup: () => Promise.resolve([{ address, family: 4 }]),
  });
  const dev = (address = "127.0.0.1") => ({ ...devNoCa(address), ca: cert });
  const url = (path: string) => `https://${HOST}${path}`;
  const H = { id: "approval:abc", timestamp: "1797000000", signature: "v1,c2ln" };
  const body = '{"type":"approval.requested"}';
  const post = (path: string, o: WebhookPostOptions = dev()) =>
    boundedPostWebhook(url(path), o, H, body);

  it("sends the body and exactly the headers of ADR-028 §2.4, and nothing else", async () => {
    const r = await post("/ok");
    expect(r).toEqual({ kind: "response", status: 200, requestSent: true, retryAfter: null });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method: "POST", path: "/ok", body });
    expect(Object.keys(seen[0]?.headers ?? {}).sort()).toEqual(
      [
        "accept",
        "connection",
        "content-length",
        "content-type",
        "host",
        "user-agent",
        "webhook-id",
        "webhook-signature",
        "webhook-timestamp",
      ].sort(),
    );
    expect(seen[0]?.headers).toMatchObject({
      "content-type": "application/json",
      "user-agent": "Levyrail-Webhooks/1",
      "webhook-id": H.id,
      "webhook-timestamp": H.timestamp,
      "webhook-signature": H.signature,
    });
  });

  it("a caller cannot add a header: an extra member of the headers is not sent", async () => {
    const extra = { ...H, authorization: "Bearer x", cookie: "a=b" } as never;
    await boundedPostWebhook(url("/ok"), dev(), extra, body);
    expect(seen[0]?.headers.authorization).toBeUndefined();
    expect(seen[0]?.headers.cookie).toBeUndefined();
  });

  it("returns the status of any answer and never follows a redirect", async () => {
    expect(await post("/boom")).toMatchObject({ status: 500, requestSent: true });
    expect(await post("/busy")).toMatchObject({ status: 503, retryAfter: "120" });
    expect(await post("/limit")).toMatchObject({
      status: 429,
      retryAfter: "Wed, 21 Oct 2026 07:28:00 GMT",
    });
    seen = [];
    expect(await post("/redirect")).toMatchObject({ kind: "response", status: 302 });
    expect(seen.map((s) => s.path)).toEqual(["/redirect"]);
  });

  it("a 2xx with a body over the cap is still a response, and nothing of the answer is returned", async () => {
    const r = await post("/big");
    expect(r).toEqual({ kind: "response", status: 200, requestSent: true, retryAfter: null });
    expect(JSON.stringify(await post("/boom"))).not.toContain("secret-internal-trace");
  });

  it("a result carries no URL, host, address, path or query (AC-N4)", async () => {
    const link = (path: string) => `https://${HOST}${path}`;
    const marked = "/p-MARKER1?token=MARKER2";
    const answer = await boundedPostWebhook(link(marked), dev(), H, body);
    const refused = await boundedPostWebhook(link(marked), dev("10.0.0.7"), H, body);
    const refusedProd = await boundedPostWebhook(
      link(marked),
      {
        devPrivateHosts: new Set<string>(),
        env: {},
        lookup: () => Promise.resolve([{ address: "10.0.0.7", family: 4 }]),
      },
      H,
      body,
    );
    const silent = { ...dev(), timeoutMs: 300 };
    const timeout = await boundedPostWebhook(link("/silent?token=MARKER2"), silent, H, body);
    const bad = await boundedPostWebhook("http://x/p-MARKER1?token=MARKER2", dev(), H, body);
    for (const r of [answer, refused, refusedProd, timeout, bad]) {
      const text = JSON.stringify(r);
      for (const leak of [HOST, "127.0.0.1", "10.0.0.7", "MARKER1", "MARKER2", "http"])
        expect(text).not.toContain(leak);
    }
  });

  it("a header value that cannot be sent is refused as a programming error, before anything leaves", async () => {
    for (const bad of [
      { ...H, id: "a\r\nx-evil: 1" },
      { ...H, id: "has.dot" },
      { ...H, id: "" },
      { ...H, timestamp: "17e9" },
      { ...H, timestamp: "1\u0100" },
      { ...H, signature: "v2,abc" },
      { ...H, signature: "v1,abc\r\nx: y" },
    ])
      await expect(boundedPostWebhook(url("/ok"), dev(), bad, body)).rejects.toThrow(
        "invalid_webhook_header",
      );
    expect(seen).toHaveLength(0);
  });

  it("a 2xx whose body is cut after the status line is still the status (AC-N6)", async () => {
    expect(await post("/cut-after-status")).toEqual({
      kind: "response",
      status: 200,
      requestSent: true,
      retryAfter: null,
    });
  });

  it("no answer after the request left is a timeout with requestSent true", async () => {
    const r = await post("/silent", { ...dev(), timeoutMs: 400 });
    expect(r).toEqual({ kind: "error", error: "timeout", requestSent: true });
  });

  it("a connection cut after the handshake is requestSent true", async () => {
    expect(await post("/cut")).toMatchObject({ kind: "error", requestSent: true });
  });

  it("a refused connection is `connect` and the request did not leave", async () => {
    const closed = createServer({});
    closed.listen(0, "127.0.0.1");
    await once(closed, "listening");
    const free = (closed.address() as AddressInfo).port;
    closed.close();
    await once(closed, "close");
    const r = await boundedPostWebhook(url("/ok"), { ...dev(), port: free }, H, body);
    expect(r).toEqual({ kind: "error", error: "connect", requestSent: false });
  });

  it("a certificate the system does not trust is `tls`, with the request not sent", async () => {
    const noCa = devNoCa();
    const r = await post("/ok", noCa);
    expect(r).toEqual({ kind: "error", error: "tls", requestSent: false });
    expect(seen).toHaveLength(0);
  });

  it("refuses before any lookup: http, user information, an IP literal, port other than 443", async () => {
    let lookups = 0;
    const o = {
      devPrivateHosts: new Set<string>(),
      lookup: () => {
        lookups++;
        return Promise.resolve([{ address: "93.184.216.34", family: 4 }]);
      },
    };
    for (const bad of [
      "http://hooks.test/x",
      "https://user:pw@hooks.test/x",
      "https://93.184.216.34/x",
      "https://[2606:2800:220:1::1]/x",
      "https://hooks.test:8443/x",
      "not a url",
    ])
      expect(await boundedPostWebhook(bad, o, H, body)).toEqual({
        kind: "error",
        error: "blocked_host",
        requestSent: false,
      });
    expect(lookups).toBe(0);
  });

  it("a private address outside development and a metadata address always are blocked_address, before connecting", async () => {
    const prod = { devPrivateHosts: new Set([HOST]), env: { LEVYRAIL_ENV: "production" } };
    for (const address of ["10.0.0.7", "127.0.0.1", "192.168.1.5", "::1", "fd00::1"])
      expect(
        await boundedPostWebhook(
          url("/ok"),
          {
            ...prod,
            lookup: () => Promise.resolve([{ address, family: address.includes(":") ? 6 : 4 }]),
          },
          H,
          body,
        ),
      ).toEqual({ kind: "error", error: "blocked_address", requestSent: false });
    expect(await post("/ok", dev("169.254.169.254"))).toMatchObject({ error: "blocked_address" });
    // One bad address among good ones refuses the host, whatever their order.
    const mixed = () =>
      Promise.resolve([
        { address: "93.184.216.34", family: 4 },
        { address: "10.0.0.7", family: 4 },
      ]);
    expect(await boundedPostWebhook(url("/ok"), { ...prod, lookup: mixed }, H, body)).toMatchObject(
      { error: "blocked_address" },
    );
    expect(seen).toHaveLength(0);
  });

  it("a lookup that fails is `dns` and one that outlasts the deadline is `timeout`, neither sent", async () => {
    const failing = { ...dev(), lookup: () => Promise.reject(new Error("ENOTFOUND")) };
    expect(await post("/ok", failing)).toEqual({ kind: "error", error: "dns", requestSent: false });
    const throwing = {
      ...dev(),
      lookup: (): Promise<never> => {
        throw new Error("sync");
      },
    };
    expect(await post("/ok", throwing)).toEqual({
      kind: "error",
      error: "dns",
      requestSent: false,
    });
    const empty = { ...dev(), lookup: () => Promise.resolve([]) };
    expect(await post("/ok", empty)).toEqual({ kind: "error", error: "dns", requestSent: false });
    const slow = { ...dev(), timeoutMs: 100, lookup: () => new Promise<never>(() => undefined) };
    expect(await post("/ok", slow)).toEqual({
      kind: "error",
      error: "timeout",
      requestSent: false,
    });
  });

  it("a development option outside development is a programming error", async () => {
    const prod = { devPrivateHosts: new Set<string>(), env: { LEVYRAIL_ENV: "production" } };
    await expect(boundedPostWebhook(url("/ok"), { ...prod, ca: cert }, H, body)).rejects.toThrow(
      "dev_option_outside_development",
    );
    await expect(boundedPostWebhook(url("/ok"), { ...prod, port: 8443 }, H, body)).rejects.toThrow(
      "dev_option_outside_development",
    );
  });
});
