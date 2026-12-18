// The store checks of the WooCommerce connect flow (docs/connectors/woocommerce.md §5, ADR-011c §2
// items 4 and 5; test cases 12 and 14 of spec §9, the parts that talk to the store) against local
// HTTPS stores with a test certificate. Two stores run side by side, so a key of one can be shown to
// reach that store only. Hosts resolve through an injected lookup; loopback is allowed only as a
// development host, as for every other bounded read.
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import type { IncomingHttpHeaders } from "node:http";
import { type Server, createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  type StoreNetwork,
  discoverRest,
  isConsumerKey,
  isConsumerSecret,
  parseStoreUrl,
  verifyReadOnlyKey,
} from "../src/woocommerce-connect/store-checks.js";

const HOST_A = "shop-a.test";
const HOST_B = "shop-b.test";
const KEY = {
  consumerKey: `ck_${"a1".repeat(20)}`,
  consumerSecret: `cs_${"b2".repeat(20)}`,
};
const BASIC = `Basic ${Buffer.from(`${KEY.consumerKey}:${KEY.consumerSecret}`).toString("base64")}`;

interface Seen {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
}
type Reply = { status: number; body?: string; type?: string; location?: string; hang?: boolean };

/** One store: answers by `method path`, as set by the test; records every request it gets. */
class Store {
  readonly seen: Seen[] = [];
  replies = new Map<string, Reply>();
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
      const r = this.replies.get(`${method} ${url}`) ?? { status: 404, body: "{}" };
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
}

const INDEX = "GET /wp-json/?_fields=namespaces";
const PRODUCTS = "GET /wp-json/wc/v3/products?per_page=1&_fields=id";
const PROBE = "DELETE /wp-json/wc/v3/products/0";
const AUTH_ERROR = JSON.stringify({ code: "woocommerce_rest_authentication_error", message: "x" });

describe("WooCommerce store checks", () => {
  let cert = "";
  let a: Store;
  let b: Store;

  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), "levyrail-woo-"));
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
          `subjectAltName=DNS:${HOST_A},DNS:${HOST_B}`,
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
    a = new Store(cert, key);
    b = new Store(cert, key);
    await a.start();
    await b.start();
  });
  afterAll(() => {
    a.stop();
    b.stop();
  });
  beforeEach(() => {
    a.seen.length = 0;
    b.seen.length = 0;
    a.replies = new Map();
    b.replies = new Map();
  });

  /** Development settings that let the test hosts resolve to loopback. */
  const net = (store: Store, over: Partial<StoreNetwork> = {}): StoreNetwork => ({
    devPrivateHosts: new Set([HOST_A, HOST_B]),
    env: { LEVYRAIL_ENV: "development" },
    ca: cert,
    timeoutMs: 3_000,
    lookup: () => Promise.resolve([{ address: "127.0.0.1", family: 4 }]),
    devPort: store.port,
    ...over,
  });
  /** Production settings: no development CA, no development host, whatever the address. */
  const prodNet = (_store: Store, lookup: NonNullable<StoreNetwork["lookup"]>): StoreNetwork => ({
    devPrivateHosts: new Set(),
    env: { LEVYRAIL_ENV: "production" },
    timeoutMs: 3_000,
    lookup,
  });
  const readOnlyStore = (s: Store) => {
    s.replies.set(INDEX, { status: 200, body: '{"namespaces":["wp/v2","wc/v3","wc/store"]}' });
    s.replies.set(PRODUCTS, { status: 200, body: '[{"id":7}]' });
    s.replies.set(PROBE, { status: 401, body: AUTH_ERROR });
  };

  describe("parseStoreUrl", () => {
    it("keeps the host and nothing else, lower case, punycode for an international name", () => {
      const host = (v: unknown) => {
        const r = parseStoreUrl(v);
        return r.ok ? r.value.host : r.code;
      };
      expect(host("https://Shop.Example.com/")).toBe("shop.example.com");
      expect(host("shop.example.com")).toBe("shop.example.com");
      expect(host("  https://shop.example.com/a/b?x=1#f  ")).toBe("shop.example.com");
      expect(host("https://xn--bcher-kva.example/")).toBe("xn--bcher-kva.example");
      expect(host("https://bücher.example/")).toBe("xn--bcher-kva.example");
      expect(host("https://a.b.c.example.co.uk")).toBe("a.b.c.example.co.uk");
      // The default port is the URL's own and names the same store.
      expect(host("https://shop.example.com:443/")).toBe("shop.example.com");
    });

    it("refuses what is not a public https store name", () => {
      for (const v of [
        undefined,
        null,
        7,
        {},
        "",
        "   ",
        "http://shop.example.com",
        "ftp://shop.example.com",
        "javascript:alert(1)",
        "https://",
        "https://user:pw@shop.example.com",
        "https://user@shop.example.com",
        "https://shop.example.com:8443",
        "https://127.0.0.1",
        "https://127.1",
        "https://0x7f.0x1",
        "https://2130706433",
        "https://[::1]",
        "https://[::ffff:127.0.0.1]",
        "https://localhost",
        "https://shop",
        "https://shop.example.com\nhost",
        "https://shop .example.com",
        `https://${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(60)}.${"d".repeat(30)}.example`,
        `https://shop.example.com/${"x".repeat(2100)}`,
      ]) {
        expect(parseStoreUrl(v), JSON.stringify(v)).toEqual({
          ok: false,
          code: "invalid_store",
        });
      }
    });

    it("refuses Levyrail's own hosts, and the deployment's from configuration", () => {
      for (const v of [
        "https://api.levyrail.com",
        "https://levyrail.com",
        "https://deep.sub.levyrail.com/",
        "https://levyrail-api.onrender.com",
      ]) {
        expect(parseStoreUrl(v), v).toEqual({ ok: false, code: "invalid_store" });
      }
      expect(parseStoreUrl("https://app.example.org")).toMatchObject({ ok: true });
      expect(parseStoreUrl("https://app.example.org", new Set(["app.example.org"]))).toEqual({
        ok: false,
        code: "invalid_store",
      });
    });
  });

  describe("key forms", () => {
    it("accepts exactly ck_ + 40 hex and cs_ + 40 hex", () => {
      expect(isConsumerKey(KEY.consumerKey)).toBe(true);
      expect(isConsumerSecret(KEY.consumerSecret)).toBe(true);
      for (const v of [
        `ck_${"a".repeat(39)}`,
        `ck_${"a".repeat(41)}`,
        `ck_${"A".repeat(40)}`,
        `ck_${"g".repeat(40)}`,
        `cs_${"a".repeat(40)}`,
        `x${KEY.consumerKey}`,
        `${KEY.consumerKey}\n`,
        7,
        null,
      ]) {
        expect(isConsumerKey(v), String(v)).toBe(false);
      }
      expect(isConsumerSecret(KEY.consumerKey)).toBe(false);
    });
  });

  describe("discoverRest", () => {
    it("accepts a store that lists wc/v3, asking with no key, no redirect and the one path", async () => {
      readOnlyStore(a);
      expect(await discoverRest(HOST_A, net(a))).toEqual({ ok: true, value: true });
      expect(a.seen).toHaveLength(1);
      expect(a.seen[0]).toMatchObject({ method: "GET", url: "/wp-json/?_fields=namespaces" });
      expect(a.seen[0]?.headers.authorization).toBeUndefined();
    });

    it("is rest_unavailable for a store without wc/v3 and for any answer that is not its index", async () => {
      const cases: Reply[] = [
        { status: 200, body: '{"namespaces":["wp/v2"]}' },
        { status: 200, body: '{"namespaces":"wc/v3"}' },
        { status: 200, body: '{"namespaces":[]}' },
        { status: 200, body: '["wc/v3"]' },
        { status: 200, body: "{}" },
        { status: 200, body: "<html>wc/v3</html>", type: "text/html" },
        { status: 200, body: "" },
        { status: 404, body: '{"namespaces":["wc/v3"]}' },
        { status: 500, body: '{"namespaces":["wc/v3"]}' },
      ];
      for (const c of cases) {
        a.replies.set(INDEX, c);
        expect(await discoverRest(HOST_A, net(a)), JSON.stringify(c)).toEqual({
          ok: false,
          code: "rest_unavailable",
        });
      }
    });

    it("does not follow a redirect, so a store behind one cannot connect and nothing else is asked", async () => {
      a.replies.set(INDEX, {
        status: 301,
        location: `https://${HOST_B}:${String(b.port)}/wp-json/`,
      });
      readOnlyStore(b);
      expect(await discoverRest(HOST_A, net(a))).toEqual({ ok: false, code: "rest_unavailable" });
      expect(a.seen).toHaveLength(1);
      expect(b.seen).toEqual([]);
    });

    it("sends nothing to a host that resolves to a private or metadata address in production", async () => {
      readOnlyStore(a);
      for (const address of ["10.0.0.7", "127.0.0.1", "169.254.169.254", "192.168.1.5"]) {
        const prod = prodNet(a, () => Promise.resolve([{ address, family: 4 }]));
        expect(await discoverRest(HOST_A, prod), address).toEqual({
          ok: false,
          code: "rest_unavailable",
        });
      }
      // One private address among public ones is enough to refuse the host.
      const mixed = prodNet(a, () =>
        Promise.resolve([
          { address: "93.184.216.34", family: 4 },
          { address: "10.0.0.7", family: 4 },
        ]),
      );
      expect(await discoverRest(HOST_A, mixed)).toEqual({ ok: false, code: "rest_unavailable" });
      expect(a.seen).toEqual([]);
    });

    it("gives up on an index larger than the cap", async () => {
      a.replies.set(INDEX, {
        status: 200,
        body: `{"namespaces":["wc/v3"],"x":"${"y".repeat(1024 * 1024)}"}`,
      });
      expect(await discoverRest(HOST_A, net(a))).toEqual({ ok: false, code: "rest_unavailable" });
    });
  });

  describe("verifyReadOnlyKey (D-w1)", () => {
    it("stores the key only for the pair: the key check answers 200, then the probe is refused with 401 and the auth code", async () => {
      readOnlyStore(a);
      expect(await verifyReadOnlyKey(HOST_A, KEY, net(a))).toEqual({ ok: true, value: true });
      expect(a.seen.map((s) => `${s.method} ${s.url}`)).toEqual([PRODUCTS, PROBE]);
      // The key goes in the Basic header of both calls, never in a query string.
      for (const s of a.seen) {
        expect(s.headers.authorization).toBe(BASIC);
        expect(s.url).not.toContain("consumer_");
        expect(s.url).not.toContain(KEY.consumerKey);
      }
    });

    it("sends no write when the key check fails: a key that does not authenticate is not proof of a read key", async () => {
      for (const c of [
        { status: 401, body: AUTH_ERROR },
        { status: 403, body: "{}" },
        { status: 404, body: "{}" },
        { status: 500, body: "{}" },
        { status: 200, body: "{}" },
        { status: 200, body: "not json" },
        { status: 200, body: '"[]"' },
        // A list, but not a 200: only the store's own acceptance of the key counts.
        { status: 401, body: "[]" },
        { status: 403, body: "[]" },
        { status: 500, body: "[]" },
        { status: 201, body: "[]" },
        { status: 301, location: "/elsewhere" },
      ] as Reply[]) {
        a.seen.length = 0;
        a.replies.set(PRODUCTS, c);
        a.replies.set(PROBE, { status: 401, body: AUTH_ERROR });
        expect(await verifyReadOnlyKey(HOST_A, KEY, net(a)), JSON.stringify(c)).toEqual({
          ok: false,
          code: "key_check_failed",
        });
        expect(
          a.seen.map((s) => s.method),
          JSON.stringify(c),
        ).toEqual(["GET"]);
      }
    });

    it("tells a key that can write: 404, 400 or a 2xx of the probe is key_can_write", async () => {
      for (const status of [404, 400, 200, 204]) {
        a.seen.length = 0;
        readOnlyStore(a);
        a.replies.set(PROBE, {
          status,
          body: JSON.stringify({ code: "woocommerce_rest_product_invalid_id" }),
        });
        expect(await verifyReadOnlyKey(HOST_A, KEY, net(a)), String(status)).toEqual({
          ok: false,
          code: "key_can_write",
        });
        expect(
          a.seen.filter((s) => s.method === "DELETE"),
          String(status),
        ).toHaveLength(1);
      }
    });

    it("stores nothing for any other answer of the probe, and never sends it twice", async () => {
      const cases: Reply[] = [
        { status: 401, body: JSON.stringify({ code: "rest_forbidden" }) },
        { status: 401, body: JSON.stringify({ code: "woocommerce_rest_cannot_view" }) },
        { status: 401, body: JSON.stringify({ message: "no code" }) },
        { status: 401, body: "<html>401</html>", type: "text/html" },
        { status: 401, body: "" },
        { status: 401, body: '["woocommerce_rest_authentication_error"]' },
        { status: 403, body: AUTH_ERROR },
        { status: 500, body: AUTH_ERROR },
        { status: 503, body: "{}" },
        { status: 301, location: "/elsewhere" },
      ];
      for (const c of cases) {
        a.seen.length = 0;
        readOnlyStore(a);
        a.replies.set(PROBE, c);
        expect(await verifyReadOnlyKey(HOST_A, KEY, net(a)), JSON.stringify(c)).toEqual({
          ok: false,
          code: "key_check_failed",
        });
        expect(
          a.seen.filter((s) => s.method === "DELETE"),
          JSON.stringify(c),
        ).toHaveLength(1);
      }
    });

    it("matches the code, never the message", async () => {
      readOnlyStore(a);
      a.replies.set(PROBE, {
        status: 401,
        body: JSON.stringify({ code: "woocommerce_rest_authentication_error", message: "Fehler" }),
      });
      expect(await verifyReadOnlyKey(HOST_A, KEY, net(a))).toMatchObject({ ok: true });
      a.replies.set(PROBE, {
        status: 401,
        body: JSON.stringify({ code: "other", message: "woocommerce_rest_authentication_error" }),
      });
      expect(await verifyReadOnlyKey(HOST_A, KEY, net(a))).toEqual({
        ok: false,
        code: "key_check_failed",
      });
      // The code is matched exactly: not in another case, not with a space.
      for (const code of [
        "WOOCOMMERCE_REST_AUTHENTICATION_ERROR",
        "woocommerce_rest_authentication_error ",
      ]) {
        a.replies.set(PROBE, { status: 401, body: JSON.stringify({ code }) });
        expect(await verifyReadOnlyKey(HOST_A, KEY, net(a)), code).toEqual({
          ok: false,
          code: "key_check_failed",
        });
      }
    });

    it("stores nothing for a probe that hangs, and does not send it again", async () => {
      readOnlyStore(a);
      a.replies.set(PROBE, { status: 200, hang: true });
      expect(await verifyReadOnlyKey(HOST_A, KEY, net(a, { timeoutMs: 300 }))).toEqual({
        ok: false,
        code: "key_check_failed",
      });
      expect(a.seen.filter((s) => s.method === "DELETE")).toHaveLength(1);
    });

    it("treats a 3xx without a Location, a reply over the size cap and a 2xx as the probe's own answers", async () => {
      readOnlyStore(a);
      for (const status of [300, 304]) {
        a.replies.set(PROBE, { status });
        expect(await verifyReadOnlyKey(HOST_A, KEY, net(a)), String(status)).toEqual({
          ok: false,
          code: "key_check_failed",
        });
      }
      a.replies.set(PROBE, { status: 401, body: `{"code":"x","pad":"${"y".repeat(70 * 1024)}"}` });
      expect(await verifyReadOnlyKey(HOST_A, KEY, net(a))).toEqual({
        ok: false,
        code: "key_check_failed",
      });
      for (const status of [201, 299]) {
        a.replies.set(PROBE, { status, body: "{}" });
        expect(await verifyReadOnlyKey(HOST_A, KEY, net(a)), String(status)).toEqual({
          ok: false,
          code: "key_can_write",
        });
      }
    });

    it("does not trust its caller's host: an IP literal, Levyrail's own host or a deployment host gets no request", async () => {
      readOnlyStore(a);
      for (const host of [
        "93.184.216.34",
        "api.levyrail.com",
        "levyrail-mcp.onrender.com",
        "a.com/x?",
        "localhost",
        "",
      ]) {
        expect(await verifyReadOnlyKey(host, KEY, net(a)), host).toEqual({
          ok: false,
          code: "key_check_failed",
        });
        expect(await discoverRest(host, net(a)), host).toEqual({
          ok: false,
          code: "invalid_store",
        });
      }
      const own = net(a, { ownHosts: new Set([HOST_A]) });
      expect(await verifyReadOnlyKey(HOST_A, KEY, own)).toEqual({
        ok: false,
        code: "key_check_failed",
      });
      expect(await discoverRest(HOST_A, own)).toEqual({ ok: false, code: "invalid_store" });
      expect(a.seen).toEqual([]);
    });

    it("refuses a development port outside development, before any request", async () => {
      readOnlyStore(a);
      const prod = (): StoreNetwork => ({
        devPrivateHosts: new Set(),
        env: { LEVYRAIL_ENV: "production" },
        lookup: () => Promise.resolve([{ address: "93.184.216.34", family: 4 }]),
        devPort: a.port,
      });
      await expect(verifyReadOnlyKey(HOST_A, KEY, prod())).rejects.toThrow(
        "dev_port_outside_development",
      );
      await expect(discoverRest(HOST_A, prod())).rejects.toThrow("dev_port_outside_development");
      expect(a.seen).toEqual([]);
    });

    it("refuses a key that is not of the store's form before any request", async () => {
      readOnlyStore(a);
      for (const bad of [
        { consumerKey: "ck_short", consumerSecret: KEY.consumerSecret },
        { consumerKey: KEY.consumerKey, consumerSecret: "cs_short" },
        { consumerKey: KEY.consumerSecret, consumerSecret: KEY.consumerKey },
        { consumerKey: "", consumerSecret: "" },
      ]) {
        expect(await verifyReadOnlyKey(HOST_A, bad, net(a))).toEqual({
          ok: false,
          code: "key_check_failed",
        });
      }
      expect(a.seen).toEqual([]);
    });

    it("resolves the host once, so the key check and the probe go to one checked address", async () => {
      readOnlyStore(a);
      let calls = 0;
      // The first answer is the loopback address the store listens on; a later one would be private.
      // A second lookup would make the probe go elsewhere (here: a metadata address, refused whatever the host).
      const lookup = () => {
        calls += 1;
        return Promise.resolve([
          { address: calls === 1 ? "127.0.0.1" : "169.254.169.254", family: 4 },
        ]);
      };
      expect(await verifyReadOnlyKey(HOST_A, KEY, net(a, { lookup }))).toEqual({
        ok: true,
        value: true,
      });
      expect(calls).toBe(1);
      expect(a.seen.map((s) => s.method)).toEqual(["GET", "DELETE"]);
    });

    it("sends the key to the flow's host only, and a key of one store never reaches the other", async () => {
      readOnlyStore(a);
      readOnlyStore(b);
      // Store B is a store whose key can write; store A's is read-only. Each is judged on its own.
      b.replies.set(PROBE, { status: 404, body: '{"code":"woocommerce_rest_product_invalid_id"}' });
      expect(await verifyReadOnlyKey(HOST_A, KEY, net(a))).toMatchObject({ ok: true });
      expect(b.seen).toEqual([]);
      expect(await verifyReadOnlyKey(HOST_B, KEY, net(b))).toEqual({
        ok: false,
        code: "key_can_write",
      });
      expect(a.seen).toHaveLength(2);
      // A redirect to the other store is not followed: the header is not sent a second time.
      a.seen.length = 0;
      b.seen.length = 0;
      a.replies.set(PRODUCTS, { status: 302, location: `https://${HOST_B}:${String(b.port)}/x` });
      expect(await verifyReadOnlyKey(HOST_A, KEY, net(a))).toEqual({
        ok: false,
        code: "key_check_failed",
      });
      expect(b.seen).toEqual([]);
    });

    it("sends nothing to a store that resolves to a private address in production", async () => {
      readOnlyStore(a);
      const prod = prodNet(a, () => Promise.resolve([{ address: "10.0.0.7", family: 4 }]));
      expect(await verifyReadOnlyKey(HOST_A, KEY, prod)).toEqual({
        ok: false,
        code: "key_check_failed",
      });
      expect(a.seen).toEqual([]);
    });

    it("leaves no part of the key in what it returns", async () => {
      const shown: string[] = [];
      for (const probe of [
        { status: 401, body: AUTH_ERROR },
        { status: 404, body: "{}" },
        { status: 500, body: "{}" },
      ]) {
        readOnlyStore(a);
        a.replies.set(PROBE, probe);
        shown.push(JSON.stringify(await verifyReadOnlyKey(HOST_A, KEY, net(a))));
      }
      for (const text of shown) {
        expect(text).not.toContain(KEY.consumerKey);
        expect(text).not.toContain(KEY.consumerSecret);
        expect(text).not.toContain(BASIC.slice(6));
      }
    });
  });

  describe("the one non-GET call", () => {
    /** Every `.ts` file under the given roots, without dependencies and build output. */
    const sources = (root: string): string[] =>
      readdirSync(root).flatMap((name) => {
        if (name === "node_modules" || name === "dist") return [];
        const path = join(root, name);
        return statSync(path).isDirectory()
          ? sources(path)
          : /\.(ts|tsx|mts)$/.test(name)
            ? [path]
            : [];
      });

    it("is made by this module and by no other source: not by the worker's reads, not by an adapter, not by a route", () => {
      const repo = join(__dirname, "..", "..", "..");
      const users = [...sources(join(repo, "apps")), ...sources(join(repo, "packages"))].filter(
        (f) => /\bboundedDelete\b/.test(readFileSync(f, "utf8")),
      );
      expect(users.map((f) => f.slice(repo.length + 1)).sort()).toEqual(
        [
          "apps/api/src/woocommerce-connect/store-checks.ts",
          "packages/bounded-http/src/bounded.ts",
          "packages/bounded-http/test/delete.test.ts",
        ].sort(),
      );
    });
  });
});
