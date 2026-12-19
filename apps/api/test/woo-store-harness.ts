// Local HTTPS stores for the WooCommerce connect tests: a test certificate for two store names, and
// stores that answer by `method path` as the test sets, and record every request they get.
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { IncomingHttpHeaders } from "node:http";
import { type Server, createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StoreNetwork } from "../src/woocommerce-connect/store-checks.js";

export const HOST_A = "shop-a.test";
export const HOST_B = "shop-b.test";
export const KEY = {
  consumerKey: `ck_${"a1".repeat(20)}`,
  consumerSecret: `cs_${"b2".repeat(20)}`,
};
export const BASIC = `Basic ${Buffer.from(`${KEY.consumerKey}:${KEY.consumerSecret}`).toString("base64")}`;

export const INDEX = "GET /wp-json/?_fields=namespaces";
export const PRODUCTS = "GET /wp-json/wc/v3/products?per_page=1&_fields=id";
export const PROBE = "DELETE /wp-json/wc/v3/products/0";
export const AUTH_ERROR = JSON.stringify({
  code: "woocommerce_rest_authentication_error",
  message: "x",
});

export interface Seen {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
}
export type Reply = {
  status: number;
  body?: string;
  type?: string;
  location?: string;
  hang?: boolean;
};

/** WooCommerce's answer to a key it does not know, on its REST routes only. */
const denied = (accept: string | null, url: string, got: string | undefined): Reply | null =>
  accept !== null && url.startsWith("/wp-json/wc/v3") && got !== accept
    ? { status: 401, body: AUTH_ERROR }
    : null;

/** A test certificate for both store names, and its key. */
export function makeCert(extraHosts: readonly string[] = []): { cert: string; key: string } {
  const dir = mkdtempSync(join(tmpdir(), "levyrail-woo-"));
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
        `subjectAltName=${[HOST_A, HOST_B, ...extraHosts].map((h) => `DNS:${h}`).join(",")}`,
        "-keyout",
        join(dir, "key.pem"),
        "-out",
        join(dir, "cert.pem"),
      ],
      { stdio: "ignore" },
    );
    return {
      cert: readFileSync(join(dir, "cert.pem"), "utf8"),
      key: readFileSync(join(dir, "key.pem"), "utf8"),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** One store: answers by `method path`, as set by the test; records every request it gets. */
export class Store {
  readonly seen: Seen[] = [];
  replies = new Map<string, Reply>();
  /** The one `Authorization` value this store accepts on its REST routes; null: any. */
  accept: string | null = null;
  server!: Server;
  port = 0;
  constructor(
    private readonly cert: string,
    private readonly key: string,
  ) {}
  async start() {
    this.server = createServer({ cert: this.cert, key: this.key }, (req, res) => {
      const method = req.method ?? "";
      const url = req.url ?? "/";
      this.seen.push({ method, url, headers: req.headers });
      req.resume();
      const r = denied(this.accept, url, req.headers.authorization) ??
        this.replies.get(`${method} ${url}`) ?? { status: 404, body: "{}" };
      if (r.hang === true) return;
      res.writeHead(r.status, {
        "content-type": r.type ?? "application/json",
        ...(r.location === undefined ? {} : { location: r.location }),
      });
      res.end(r.body ?? "");
    });
    this.server.listen(0, "127.0.0.1");
    await once(this.server, "listening");
    this.port = (this.server.address() as AddressInfo).port;
  }
  stop() {
    this.server.closeAllConnections();
    this.server.close();
  }
  /** A store whose key is read-only: the index lists wc/v3, the key check passes, the probe is refused. */
  readOnly() {
    this.replies.set(INDEX, { status: 200, body: '{"namespaces":["wp/v2","wc/v3","wc/store"]}' });
    this.replies.set(PRODUCTS, { status: 200, body: '[{"id":7}]' });
    this.replies.set(PROBE, { status: 401, body: AUTH_ERROR });
  }
}

/** Development settings that let the test hosts resolve to loopback. */
export const devNetwork = (
  store: Store,
  cert: string,
  over: Partial<StoreNetwork> = {},
): StoreNetwork => ({
  devPrivateHosts: new Set([HOST_A, HOST_B]),
  env: { LEVYRAIL_ENV: "development" },
  ca: cert,
  timeoutMs: 3_000,
  lookup: () => Promise.resolve([{ address: "127.0.0.1", family: 4 }]),
  devPort: store.port,
  ...over,
});

/**
 * Both stores behind one local HTTPS server, told apart by the `Host` header: one port serves the
 * development network of a flow that may touch either, and each store keeps its own replies and the
 * list of requests it got.
 */
export class Stores {
  private readonly one = new Map<string, Store>();
  private server!: Server;
  port = 0;
  constructor(
    private readonly cert: string,
    private readonly key: string,
  ) {}
  /** The store of this host name. */
  of(host: string): Store {
    let s = this.one.get(host);
    if (s === undefined) {
      s = new Store(this.cert, this.key);
      s.accept = BASIC;
      this.one.set(host, s);
    }
    return s;
  }
  /** Forget the requests seen so far, keep the replies. */
  clearSeen() {
    for (const s of this.one.values()) s.seen.length = 0;
  }
  reset() {
    for (const s of this.one.values()) {
      s.seen.length = 0;
      s.replies = new Map();
    }
  }
  async start() {
    this.server = createServer({ cert: this.cert, key: this.key }, (req, res) => {
      const host = (req.headers.host ?? "").replace(/:\d+$/, "");
      const s = this.of(host);
      const method = req.method ?? "";
      const url = req.url ?? "/";
      s.seen.push({ method, url, headers: req.headers });
      req.resume();
      const r = denied(s.accept, url, req.headers.authorization) ??
        s.replies.get(`${method} ${url}`) ?? { status: 404, body: "{}" };
      if (r.hang === true) return;
      res.writeHead(r.status, {
        "content-type": r.type ?? "application/json",
        ...(r.location === undefined ? {} : { location: r.location }),
      });
      res.end(r.body ?? "");
    });
    this.server.listen(0, "127.0.0.1");
    await once(this.server, "listening");
    this.port = (this.server.address() as AddressInfo).port;
  }
  stop() {
    this.server.closeAllConnections();
    this.server.close();
  }
  /** Production settings: no development CA, no development host, whatever the address. */
  productionNetwork(lookup: NonNullable<StoreNetwork["lookup"]>): StoreNetwork {
    return {
      devPrivateHosts: new Set(),
      env: { LEVYRAIL_ENV: "production" },
      timeoutMs: 3_000,
      lookup,
    };
  }
  network(over: Partial<StoreNetwork> = {}): StoreNetwork {
    return {
      devPrivateHosts: new Set([HOST_A, HOST_B]),
      env: { LEVYRAIL_ENV: "development" },
      ca: this.cert,
      timeoutMs: 3_000,
      lookup: () => Promise.resolve([{ address: "127.0.0.1", family: 4 }]),
      devPort: this.port,
      ...over,
    };
  }
}
