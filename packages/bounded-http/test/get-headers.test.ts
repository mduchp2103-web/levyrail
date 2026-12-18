// `boundedGet` with `keepHeaders` and `errorBodyBytes` (the WooCommerce read: the store's `Date`
// and `X-WP-TotalPages` headers, and the code of a 401 or 403), against a local HTTPS server with a
// test certificate. The host resolves through an injected lookup to loopback, a development host.
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { type Server, createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { boundedGet } from "../src/index.js";

const HOST = "store.test";
const DATE = "Fri, 18 Dec 2026 05:00:00 GMT";

describe("boundedGet: kept headers and the error body", () => {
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
    server = createServer({ cert, key }, (req, res) => {
      const path = req.url ?? "/";
      // `Date` is written by the test, not by Node, so the value is known.
      res.sendDate = false;
      if (path === "/ok")
        res
          .writeHead(200, {
            date: DATE,
            "x-wp-totalpages": "1",
            "set-cookie": ["a=1", "b=2"],
            "x-secret": "never-returned",
          })
          .end("[]");
      else if (path === "/denied")
        res.writeHead(401, { date: DATE }).end('{"code":"woocommerce_rest_authentication_error"}');
      else if (path === "/long") res.writeHead(403).end("x".repeat(40));
      else if (path === "/twice")
        res.writeHead(200, { date: DATE, "x-wp-totalpages": ["1", "999"] }).end("[]");
      else if (path === "/stalled") {
        // The headers and a part of the body, then nothing until the reader gives up.
        res.writeHead(401);
        res.write('{"code":');
      } else if (path === "/reset") {
        res.writeHead(403);
        res.write('{"code":', () => res.destroy());
      } else if (path === "/endless") {
        // A body that never ends: only a reader that stops at its cap returns.
        res.writeHead(403);
        const tick = setInterval(() => res.write("x".repeat(64)), 5);
        res.on("close", () => {
          clearInterval(tick);
        });
      } else res.writeHead(200).end("{}");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => {
    server.close();
  });

  const dev = {
    allowedHosts: new Set([HOST]),
    devPrivateHosts: new Set([HOST]),
    env: { LEVYRAIL_ENV: "development" },
    timeoutMs: 5_000,
    lookup: () => Promise.resolve([{ address: "127.0.0.1", family: 4 }]),
  };
  const url = (path: string) => `https://${HOST}:${String(port)}${path}`;

  it("returns only the named headers, lower case, each as one string", async () => {
    const r = await boundedGet(
      url("/ok"),
      { ...dev, ca: cert, keepHeaders: ["Date", "x-wp-totalpages", "set-cookie", "x-missing"] },
      "application/json",
    );
    expect(r.kind === "response" ? r.headers : "not a response").toEqual({
      date: DATE,
      "x-wp-totalpages": "1",
    });
  });

  it("adds no field when nothing is asked", async () => {
    const r = await boundedGet(url("/ok"), { ...dev, ca: cert }, "application/json");
    expect(r.kind).toBe("response");
    expect(r).not.toHaveProperty("headers");
    const e = await boundedGet(url("/denied"), { ...dev, ca: cert }, "application/json");
    expect(e).toMatchObject({ kind: "error", error: "http_error", status: 401 });
    expect(e).not.toHaveProperty("headers");
    expect(e).not.toHaveProperty("body");
  });

  it("returns the error body within its cap, and its headers", async () => {
    const r = await boundedGet(
      url("/denied"),
      { ...dev, ca: cert, keepHeaders: ["date"], errorBodyBytes: 4096 },
      "application/json",
    );
    expect(r).toMatchObject({ kind: "error", error: "http_error", status: 401 });
    if (r.kind !== "error" || r.error !== "http_error") throw new Error("not an http error");
    expect(r.headers).toEqual({ date: DATE });
    expect(r.body?.toString()).toBe('{"code":"woocommerce_rest_authentication_error"}');
  });

  it("returns no error body over its cap, and that is not an error of its own", async () => {
    const over = await boundedGet(
      url("/long"),
      { ...dev, ca: cert, errorBodyBytes: 39 },
      "application/json",
    );
    expect(over).toMatchObject({ kind: "error", error: "http_error", status: 403, body: null });
    const exact = await boundedGet(
      url("/long"),
      { ...dev, ca: cert, errorBodyBytes: 40 },
      "application/json",
    );
    expect(exact).toMatchObject({ kind: "error", error: "http_error", status: 403 });
    if (exact.kind !== "error" || exact.error !== "http_error")
      throw new Error("not an http error");
    expect(exact.body?.toString()).toBe("x".repeat(40));
  });

  it("stops reading an error body at its cap, within the deadline", async () => {
    const r = await boundedGet(
      url("/endless"),
      { ...dev, ca: cert, timeoutMs: 2_000, errorBodyBytes: 256 },
      "application/json",
    );
    expect(r).toMatchObject({ kind: "error", error: "http_error", status: 403, body: null });
  });

  it("leaves out a header sent twice, never joined", async () => {
    const r = await boundedGet(
      url("/twice"),
      { ...dev, ca: cert, keepHeaders: ["date", "x-wp-totalpages"] },
      "application/json",
    );
    expect(r.kind === "response" ? r.headers : "not a response").toEqual({ date: DATE });
  });

  it("keeps the status of an error whose body stalls or is cut off", async () => {
    const stalled = await boundedGet(
      url("/stalled"),
      { ...dev, ca: cert, timeoutMs: 500, errorBodyBytes: 4096 },
      "application/json",
    );
    expect(stalled).toMatchObject({ kind: "error", error: "http_error", status: 401, body: null });
    const reset = await boundedGet(
      url("/reset"),
      { ...dev, ca: cert, errorBodyBytes: 4096 },
      "application/json",
    );
    expect(reset).toMatchObject({ kind: "error", error: "http_error", status: 403, body: null });
  });

  it("refuses a cap that is not a whole number, and never reads past the read's size cap", async () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5])
      await expect(
        boundedGet(url("/long"), { ...dev, ca: cert, errorBodyBytes: bad }, "application/json"),
      ).rejects.toThrow("error_body_bytes_invalid");
    const capped = await boundedGet(
      url("/long"),
      { ...dev, ca: cert, maxBytes: 39, errorBodyBytes: 4096 },
      "application/json",
    );
    expect(capped).toMatchObject({ kind: "error", error: "http_error", status: 403, body: null });
  });
});
