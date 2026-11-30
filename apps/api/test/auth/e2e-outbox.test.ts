// ADR-005 §8 item 1 (founder answer 6 in #278): `GET /internal/e2e/outbox?to=<address>` reads the
// newest message the `outbox` sender kept for one address. Only with the secret, only when the
// outbox exists, never anything of another address. No database is touched: the route keeps
// nothing but what the sender holds in memory (two tenants: N/A — no tenant data).
// The real-PostgreSQL path (request → outbox → token consumed once) is e2e-outbox.pg.test.ts.
import type { Db } from "@levyrail/db";
import { describe, expect, it } from "vitest";
import { OutboxEmailSender } from "../../src/auth/email-sender.js";
import { buildOpenApi } from "../../src/openapi.js";
import { createApp } from "../../src/index.js";

const SECRET = "e2e-canary-".padEnd(40, "e");
const PATH = "/internal/e2e/outbox";
const stubDb = {} as unknown as Db;

const setup = async () => {
  const outbox = new OutboxEmailSender();
  await outbox.send({ to: "Ann@Example.com", subject: "for ann", text: "link-ann-canary" });
  await outbox.send({ to: "bob@example.com", subject: "for bob", text: "link-bob-canary" });
  const app = createApp({
    db: stubDb,
    apiKey: { pepper: "p".repeat(40) },
    e2eOutbox: { outbox, secret: SECRET },
  });
  return { outbox, app };
};
const get = (app: Awaited<ReturnType<typeof setup>>["app"], query: string, auth?: string) =>
  app.request(`${PATH}${query}`, auth === undefined ? {} : { headers: { Authorization: auth } });
const bearer = `Bearer ${SECRET}`;

describe("GET /internal/e2e/outbox (ADR-005 §8 item 1)", () => {
  it("answers the newest message of the address, normalised, with the right secret", async () => {
    const { outbox, app } = await setup();
    await outbox.send({ to: "ann@example.com", subject: "newer", text: "link-ann-newer-canary" });
    const res = await get(app, "?to=ANN%40example.com", bearer);
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const body = (await res.json()) as Record<string, string>;
    expect(Object.keys(body).sort()).toEqual(["created_at", "subject", "text", "to"]);
    expect(body).toMatchObject({
      to: "ann@example.com",
      subject: "newer",
      text: "link-ann-newer-canary",
    });
    expect(new Date(body.created_at ?? "").toISOString()).toBe(body.created_at);
  });

  it("reading consumes nothing: the same message comes back again", async () => {
    const { app } = await setup();
    const first = await (await get(app, "?to=bob@example.com", bearer)).text();
    const second = await (await get(app, "?to=bob@example.com", bearer)).text();
    expect(second).toBe(first);
  });

  it("never returns another address's message", async () => {
    const { app } = await setup();
    const bob = (await (await get(app, "?to=bob@example.com", bearer)).json()) as { text: string };
    expect(bob.text).toBe("link-bob-canary");
    for (const to of ["carl@example.com", "bo@example.com", "bob@example.org", "", "%", "bob"]) {
      const res = await get(app, `?to=${encodeURIComponent(to)}`, bearer);
      expect(res.status, to).toBe(404);
      expect(await res.text()).not.toMatch(/canary/);
    }
    // No address at all, and two addresses: nothing is guessed.
    expect((await get(app, "", bearer)).status).toBe(404);
    expect((await get(app, "?to=ann@example.com&to=bob@example.com", bearer)).status).toBe(404);
  });

  it("a wrong or missing secret is the same 404 as an unknown path, with no message in it", async () => {
    const { app } = await setup();
    // The answer of an app that has no such route at all, for the very same request.
    const bare = createApp({ db: stubDb, apiKey: { pepper: "p".repeat(40) } });
    const unknown = await bare.request(`${PATH}?to=ann@example.com`);
    expect(unknown.status).toBe(404);
    const unknownText = await unknown.text();
    const unknownHeaders = [...unknown.headers].sort();
    for (const auth of [
      undefined,
      "",
      "Bearer",
      "Bearer ",
      `Bearer ${SECRET}x`,
      `Bearer ${SECRET.slice(1)}`,
      `bearer ${SECRET}`,
      SECRET,
      `Basic ${SECRET}`,
      `Bearer  ${SECRET}`,
    ]) {
      const res = await get(app, "?to=ann@example.com", auth);
      expect(res.status, String(auth)).toBe(404);
      expect([...res.headers].sort(), String(auth)).toEqual(unknownHeaders);
      const text = await res.text();
      expect(text, String(auth)).toBe(unknownText);
      expect(text).not.toMatch(/canary/);
    }
  });

  it("the secret is read from the Authorization header only, never from the address", async () => {
    const { app } = await setup();
    expect((await get(app, `?to=ann@example.com&secret=${SECRET}`)).status).toBe(404);
    expect((await get(app, `?to=ann@example.com&access_token=${SECRET}`)).status).toBe(404);
  });

  it("only GET exists", async () => {
    const { app } = await setup();
    for (const method of ["POST", "PUT", "DELETE", "PATCH"])
      expect(
        (
          await app.request(`${PATH}?to=ann@example.com`, {
            method,
            headers: { Authorization: bearer },
          })
        ).status,
        method,
      ).toBe(404);
  });

  it("registers exactly one route with an outbox and none without", async () => {
    const { app } = await setup();
    const bare = createApp({ db: stubDb, apiKey: { pepper: "p".repeat(40) } });
    const internal = (a: typeof app) =>
      a.routes.filter((r) => r.path.startsWith("/internal/")).map((r) => `${r.method} ${r.path}`);
    expect(internal(app)).toEqual(["GET /internal/e2e/outbox"]);
    expect(internal(bare)).toEqual([]);
  });

  it("is absent without an outbox: the right secret still gets the unknown-path 404", async () => {
    const app = createApp({ db: stubDb, apiKey: { pepper: "p".repeat(40) } });
    const res = await app.request(`${PATH}?to=ann@example.com`, {
      headers: { Authorization: bearer },
    });
    expect(res.status).toBe(404);
    expect(((await res.json()) as { code: string }).code).toBe("not_found");
  });

  it("is not part of API v1: the OpenAPI document does not name it", () => {
    expect(JSON.stringify(buildOpenApi())).not.toMatch(/\/internal\/|e2e\/outbox/);
  });
});
