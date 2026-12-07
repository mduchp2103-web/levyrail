// ADR-005 §11 (issue #871): `GET /internal/e2e/client-address` says what the per-IP limits would
// count for the request: the socket address, the length of X-Forwarded-For, a keyed tag per
// entry and the tag of the address counted with the configured hops. Only with the outbox
// secret, only where the outbox is, never an X-Forwarded-For entry in clear. No database and
// no tenant data (two tenants: N/A).
import type { Db } from "@levyrail/db";
import type { Context } from "hono";
import { describe, expect, it } from "vitest";
import { OutboxEmailSender } from "../../src/auth/email-sender.js";
import { buildOpenApi } from "../../src/openapi.js";
import { createApp } from "../../src/index.js";

const SECRET = "e2e-canary-".padEnd(40, "e");
const KEY = "k".repeat(40);
const PATH = "/internal/e2e/client-address";
const stubDb = {} as unknown as Db;
const bearer = `Bearer ${SECRET}`;

/** The peer address of a test request comes from a header; the real one is the Node socket. */
const socketOf = (c: Context) => c.req.header("X-Test-Socket");

const appWith = (hops: number) =>
  createApp({
    db: stubDb,
    apiKey: { pepper: "p".repeat(40) },
    e2eOutbox: { outbox: new OutboxEmailSender(), secret: SECRET },
    rateLimit: { ipHashKey: KEY, trustedProxyHops: hops, socketAddress: socketOf },
  });

interface Answer {
  hops: number;
  socket: string | null;
  forwarded_for_count: number;
  forwarded_for_tags: (string | null)[];
  counted_tag: string | null;
}
const ask = async (app: ReturnType<typeof appWith>, socket: string, xff?: string) => {
  const headers: Record<string, string> = { Authorization: bearer, "X-Test-Socket": socket };
  if (xff !== undefined) headers["X-Forwarded-For"] = xff;
  const res = await app.request(PATH, { headers });
  return { res, body: (await res.clone().json()) as Answer, text: await res.text() };
};

describe("GET /internal/e2e/client-address (ADR-005 §11)", () => {
  it("answers the five fields with the right secret and stores nothing", async () => {
    const { res, body } = await ask(appWith(0), "10.1.2.3", "203.0.113.7, 198.51.100.9");
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(Object.keys(body).sort()).toEqual([
      "counted_tag",
      "forwarded_for_count",
      "forwarded_for_tags",
      "hops",
      "socket",
    ]);
    expect(body).toMatchObject({ hops: 0, socket: "10.1.2.3", forwarded_for_count: 2 });
    expect(body.forwarded_for_tags).toHaveLength(2);
    expect(body.forwarded_for_tags.every((t) => /^[0-9a-f]{8}$/.test(t ?? ""))).toBe(true);
  });

  it("never returns an X-Forwarded-For entry in clear", async () => {
    const { text } = await ask(appWith(1), "10.1.2.3", "203.0.113.77, 198.51.100.99");
    expect(text).not.toMatch(/203\.0\.113\.77|198\.51\.100\.99/);
  });

  it("with 0 hops it counts the socket address and ignores the header (what the limits do)", async () => {
    const app = appWith(0);
    const a = await ask(app, "10.1.2.3", "203.0.113.7");
    const b = await ask(app, "10.1.2.3", "198.51.100.9, 192.0.2.1");
    const c = await ask(app, "10.1.2.4", "203.0.113.7");
    expect(a.body.counted_tag).not.toBeNull();
    expect(b.body.counted_tag).toBe(a.body.counted_tag);
    // A rotating proxy address is one more client for the limits: visible as another tag.
    expect(c.body.counted_tag).not.toBe(a.body.counted_tag);
  });

  it("with N hops it counts the entry N from the right, and null when the chain is shorter", async () => {
    const xff = "203.0.113.1, 203.0.113.2, 203.0.113.3";
    const one = (await ask(appWith(1), "10.0.0.1", xff)).body;
    const two = (await ask(appWith(2), "10.0.0.1", xff)).body;
    const four = (await ask(appWith(4), "10.0.0.1", xff)).body;
    expect(one.counted_tag).toBe(one.forwarded_for_tags[2]);
    expect(two.counted_tag).toBe(two.forwarded_for_tags[1]);
    expect(new Set(one.forwarded_for_tags).size).toBe(3);
    expect(four.counted_tag).toBeNull();
    expect((await ask(appWith(1), "10.0.0.1")).body.counted_tag).toBeNull();
  });

  it("an entry that is not an address has a null tag, and an IPv4-mapped one is the IPv4 tag", async () => {
    const { body } = await ask(
      appWith(1),
      "10.0.0.1",
      "not-an-ip, ::ffff:203.0.113.5, 203.0.113.5",
    );
    expect(body.forwarded_for_tags[0]).toBeNull();
    expect(body.forwarded_for_tags[1]).toBe(body.forwarded_for_tags[2]);
  });

  it("the tags are keyed: another key gives other tags", async () => {
    const other = createApp({
      db: stubDb,
      apiKey: { pepper: "p".repeat(40) },
      e2eOutbox: { outbox: new OutboxEmailSender(), secret: SECRET },
      rateLimit: { ipHashKey: "z".repeat(40), trustedProxyHops: 0, socketAddress: socketOf },
    });
    const a = await ask(appWith(0), "10.1.2.3");
    const b = await ask(other, "10.1.2.3");
    expect(b.body.counted_tag).not.toBe(a.body.counted_tag);
  });

  it("a wrong or missing secret is the same 404 as an unknown path", async () => {
    const app = appWith(0);
    const bare = createApp({ db: stubDb, apiKey: { pepper: "p".repeat(40) } });
    const unknown = await bare.request(PATH);
    const unknownText = await unknown.text();
    const unknownHeaders = [...unknown.headers].sort();
    expect(unknown.status).toBe(404);
    for (const auth of [
      undefined,
      "",
      "Bearer",
      `Bearer ${SECRET}x`,
      `bearer ${SECRET}`,
      SECRET,
      `Basic ${SECRET}`,
    ]) {
      const res = await app.request(PATH, {
        headers: auth === undefined ? { "X-Test-Socket": "10.1.2.3" } : { Authorization: auth },
      });
      expect(res.status, String(auth)).toBe(404);
      expect([...res.headers].sort(), String(auth)).toEqual(unknownHeaders);
      expect(await res.text(), String(auth)).toBe(unknownText);
    }
    expect((await app.request(`${PATH}?secret=${SECRET}`)).status).toBe(404);
  });

  it("only GET exists", async () => {
    const app = appWith(0);
    for (const method of ["POST", "PUT", "DELETE", "PATCH"])
      expect((await app.request(PATH, { method, headers: { Authorization: bearer } })).status).toBe(
        404,
      );
  });

  it("is registered only with the outbox and the per-IP settings, next to the outbox route", async () => {
    const internal = (a: ReturnType<typeof appWith>) =>
      a.routes.filter((r) => r.path.startsWith("/internal/")).map((r) => `${r.method} ${r.path}`);
    expect(internal(appWith(0)).sort()).toEqual([
      "GET /internal/e2e/client-address",
      "GET /internal/e2e/outbox",
    ]);
    const noLimit = createApp({
      db: stubDb,
      apiKey: { pepper: "p".repeat(40) },
      e2eOutbox: { outbox: new OutboxEmailSender(), secret: SECRET },
    });
    expect(internal(noLimit)).toEqual(["GET /internal/e2e/outbox"]);
    const noOutbox = createApp({
      db: stubDb,
      apiKey: { pepper: "p".repeat(40) },
      rateLimit: { ipHashKey: KEY },
    });
    expect(internal(noOutbox)).toEqual([]);
    const res = await noOutbox.request(PATH, { headers: { Authorization: bearer } });
    expect(res.status).toBe(404);
  });

  it("is not part of API v1: the OpenAPI document does not name it", () => {
    expect(JSON.stringify(buildOpenApi())).not.toMatch(/client-address/);
  });
});
