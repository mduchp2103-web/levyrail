// The account read of the Mailchimp connect route (docs/api-spec-v1.md §6.6g; docs/connectors/
// mailchimp.md §5 guard 1) against local HTTPS servers with a test certificate: the data center
// comes from the key's suffix only, one call is made to that host, and each answer maps to the
// code of the spec. Two data centers run side by side, so a key can be shown to reach its own only.
// Hosts resolve through an injected lookup; loopback is allowed only as a development host.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  type MailchimpNetwork,
  mailchimpHost,
  readAccount,
} from "../src/mailchimp-connect/checks.js";
import { type Reply, Store, makeCert } from "./woo-store-harness.js";

const HOST_19 = "us19.api.mailchimp.com";
const HOST_2 = "us2.api.mailchimp.com";
const READ = "GET /3.0/?fields=account_id";
const HEX = "0123456789abcdef0123456789abcdef";
const KEY_19 = `${HEX}-us19`;
const KEY_2 = `${"fedcba9876543210".repeat(2)}-us2`;
const ok = (id = "9a8b7c"): Reply => ({ status: 200, body: JSON.stringify({ account_id: id }) });

describe("Mailchimp account read", () => {
  let cert = "";
  let dc19: Store;
  let dc2: Store;
  const net = (store: Store, over: Partial<MailchimpNetwork> = {}): MailchimpNetwork => ({
    devPrivateHosts: new Set([HOST_19, HOST_2]),
    env: { LEVYRAIL_ENV: "development" },
    ca: cert,
    timeoutMs: 1_500,
    lookup: () => Promise.resolve([{ address: "127.0.0.1", family: 4 }]),
    devPort: store.port,
    ...over,
  });

  beforeAll(async () => {
    const made = makeCert([HOST_19, HOST_2]);
    cert = made.cert;
    dc19 = new Store(made.cert, made.key);
    dc2 = new Store(made.cert, made.key);
    await dc19.start();
    await dc2.start();
  });
  afterAll(() => {
    dc19.stop();
    dc2.stop();
  });
  beforeEach(() => {
    for (const s of [dc19, dc2]) {
      s.seen.length = 0;
      s.replies = new Map();
    }
  });

  describe("the host comes from the key's suffix only", () => {
    it.each([
      [KEY_19, HOST_19],
      [KEY_2, HOST_2],
      [`${HEX}-us1`, "us1.api.mailchimp.com"],
    ])("%s → %s", (key, host) => {
      expect(mailchimpHost(key)).toBe(host);
    });

    it.each([
      ["", "empty"],
      [HEX, "no suffix"],
      [`${HEX}-eu1`, "another prefix"],
      [`${HEX}-us`, "no digit"],
      [`${HEX}-us100`, "three digits"],
      [`${HEX}-US19`, "upper case suffix"],
      [`${HEX.toUpperCase()}-us19`, "upper case hex"],
      [`${HEX.slice(1)}-us19`, "31 hex characters"],
      [`${HEX}0-us19`, "33 hex characters"],
      [`${HEX}-us\u0661\u0669`, "Arabic-Indic digits"],
      [`${HEX}-us\uff11`, "a full-width digit"],
      [`${HEX}-us19.evil.example`, "a host after the suffix"],
      [`${HEX}-us19@evil.example`, "userinfo"],
      [`${HEX}-us19/x`, "a path"],
      [`${HEX}-us19\n`, "a trailing newline"],
      [` ${HEX}-us19`, "a leading space"],
      [`evil.example/${HEX}-us19`, "a prefix"],
    ])("%j (%s) is not a key", (key) => {
      expect(mailchimpHost(key)).toBeNull();
    });

    it.each([undefined, null, 19, {}, [KEY_19]])("%j is not a key", (v) => {
      expect(mailchimpHost(v)).toBeNull();
    });

    it("a key of another form makes no call at all", async () => {
      for (const key of [`${HEX}-us19.evil.example`, `${HEX}-eu1`, HEX, "", 7])
        expect(await readAccount(key, net(dc19))).toEqual({
          ok: false,
          code: "credential_refused",
        });
      expect(dc19.seen).toHaveLength(0);
      expect(dc2.seen).toHaveLength(0);
    });
  });

  describe("the one call", () => {
    it("is one GET of the API root with the key as the Basic password, to the key's host", async () => {
      dc19.replies.set(READ, ok("abc123"));
      const r = await readAccount(KEY_19, net(dc19));
      expect(r).toEqual({ ok: true, value: { accountId: "abc123", host: HOST_19 } });
      expect(dc19.seen).toHaveLength(1);
      const [seen] = dc19.seen;
      expect(seen?.method).toBe("GET");
      expect(seen?.url).toBe("/3.0/?fields=account_id");
      expect(seen?.headers.host).toBe(`${HOST_19}:${String(dc19.port)}`);
      const basic = seen?.headers.authorization ?? "";
      expect(basic.startsWith("Basic ")).toBe(true);
      expect(Buffer.from(basic.slice(6), "base64").toString("utf8")).toBe(`levyrail:${KEY_19}`);
    });

    it("the key is in the Authorization header and in no other header or place", async () => {
      dc19.replies.set(READ, ok());
      await readAccount(KEY_19, net(dc19));
      const [seen] = dc19.seen;
      for (const [name, value] of Object.entries(seen?.headers ?? {})) {
        if (name === "authorization") continue;
        expect(`${name}: ${String(value)}`).not.toContain(HEX);
      }
      expect(seen?.url).not.toContain(HEX);
    });

    it("a key reaches the data center it names and no other", async () => {
      dc19.replies.set(READ, ok("one"));
      dc2.replies.set(READ, ok("two"));
      expect(await readAccount(KEY_19, net(dc19))).toMatchObject({ value: { accountId: "one" } });
      expect(await readAccount(KEY_2, net(dc2))).toMatchObject({
        value: { accountId: "two", host: HOST_2 },
      });
      expect(dc19.seen.map((s) => s.headers.host)).toEqual([`${HOST_19}:${String(dc19.port)}`]);
      expect(dc2.seen.map((s) => s.headers.host)).toEqual([`${HOST_2}:${String(dc2.port)}`]);
    });

    it("outside development nothing resolves to loopback, whatever the lookup says", async () => {
      const r = await readAccount(KEY_19, {
        devPrivateHosts: new Set(),
        env: { LEVYRAIL_ENV: "production" },
        timeoutMs: 1_500,
        lookup: () => Promise.resolve([{ address: "127.0.0.1", family: 4 }]),
      });
      expect(r).toEqual({ ok: false, code: "provider_unavailable" });
      expect(dc19.seen).toHaveLength(0);
    });

    it("a development port is refused outside development, before anything is sent", async () => {
      await expect(
        readAccount(KEY_19, net(dc19, { env: { LEVYRAIL_ENV: "production" } })),
      ).rejects.toThrow("dev_port_outside_development");
      expect(dc19.seen).toHaveLength(0);
    });
  });

  describe("each answer maps to the code of the spec", () => {
    it.each([400, 401, 403, 404, 410, 422])("a %i refuses the key", async (status) => {
      dc19.replies.set(READ, { status, body: "{}" });
      expect(await readAccount(KEY_19, net(dc19))).toEqual({
        ok: false,
        code: "credential_refused",
      });
    });

    it.each([429, 500, 502, 503, 504])("a %i is the provider's, not the key's", async (status) => {
      dc19.replies.set(READ, { status, body: "{}" });
      expect(await readAccount(KEY_19, net(dc19))).toEqual({
        ok: false,
        code: "provider_unavailable",
      });
    });

    it.each([300, 304, 301])("a %i without a Location is the provider's", async (status) => {
      dc19.replies.set(READ, { status, body: "{}" });
      expect(await readAccount(KEY_19, net(dc19))).toEqual({
        ok: false,
        code: "provider_unavailable",
      });
    });

    it("a 201 with a usable account_id is read, a 204 is not an answer", async () => {
      dc19.replies.set(READ, { status: 201, body: JSON.stringify({ account_id: "ok1" }) });
      expect(await readAccount(KEY_19, net(dc19))).toMatchObject({
        ok: true,
        value: { accountId: "ok1" },
      });
      dc19.replies.set(READ, { status: 204 });
      expect(await readAccount(KEY_19, net(dc19))).toEqual({
        ok: false,
        code: "provider_unavailable",
      });
    });

    it("a redirect is never followed", async () => {
      dc19.replies.set(READ, { status: 302, location: `https://${HOST_2}:${String(dc2.port)}/` });
      expect(await readAccount(KEY_19, net(dc19))).toEqual({
        ok: false,
        code: "provider_unavailable",
      });
      expect(dc2.seen).toHaveLength(0);
    });

    it.each([
      [JSON.stringify({}), "no account_id"],
      [JSON.stringify({ account_id: "" }), "an empty account_id"],
      [JSON.stringify({ account_id: 123 }), "a number"],
      [JSON.stringify({ account_id: "ABC" }), "upper case"],
      [JSON.stringify({ account_id: "a-b" }), "a hyphen"],
      [JSON.stringify({ account_id: "a".repeat(65) }), "65 characters"],
      [JSON.stringify({ account_id: null }), "null"],
    ])("a 200 object with %s is refused", async (body) => {
      dc19.replies.set(READ, { status: 200, body });
      expect(await readAccount(KEY_19, net(dc19))).toEqual({
        ok: false,
        code: "credential_refused",
      });
    });

    it("an account_id of 64 lower-case characters is accepted", async () => {
      dc19.replies.set(READ, ok("a1".repeat(32)));
      expect(await readAccount(KEY_19, net(dc19))).toMatchObject({
        ok: true,
        value: { accountId: "a1".repeat(32) },
      });
    });

    it.each([
      ["not JSON", { status: 200, body: "<html>" }],
      ["a JSON array", { status: 200, body: "[]" }],
      ["a JSON string", { status: 200, body: '"x"' }],
      [
        "an answer over the size bound",
        { status: 200, body: `{"account_id":"a","x":"${"y".repeat(70_000)}"}` },
      ],
      ["no answer before the deadline", { status: 200, hang: true }],
    ] as [string, Reply][])("%s is the provider's", async (_name, reply) => {
      dc19.replies.set(READ, reply);
      expect(await readAccount(KEY_19, net(dc19, { timeoutMs: 600 }))).toEqual({
        ok: false,
        code: "provider_unavailable",
      });
    });

    it("an unreachable data center is the provider's", async () => {
      dc19.stop();
      try {
        expect(await readAccount(KEY_19, net(dc19))).toEqual({
          ok: false,
          code: "provider_unavailable",
        });
      } finally {
        await dc19.start();
      }
    });
  });

  describe("the key is in no result", () => {
    it.each([
      ["a good key", ok(), KEY_19],
      ["a refused key", { status: 401, body: JSON.stringify({ detail: KEY_19 }) }, KEY_19],
      ["a 500", { status: 500, body: KEY_19 }, KEY_19],
      ["a 200 that echoes it", { status: 200, body: JSON.stringify({ key: KEY_19 }) }, KEY_19],
    ] as [string, Reply, string][])("%s", async (_n, reply, key) => {
      dc19.replies.set(READ, reply);
      const r = await readAccount(key, net(dc19));
      const text = JSON.stringify(r);
      expect(text).not.toContain(key);
      expect(text).not.toContain(HEX);
      expect(text).not.toContain(HEX.slice(0, 8));
    });

    it("the source has no log line and builds no URL from anything but the suffix", () => {
      const src = readFileSync(
        join(dirname(fileURLToPath(import.meta.url)), "../src/mailchimp-connect/checks.ts"),
        "utf8",
      );
      expect(src).not.toMatch(/console\.|logger|process\.stdout|process\.stderr/);
      expect(src.match(/boundedGet\(/g)).toHaveLength(1);
    });
  });
});
