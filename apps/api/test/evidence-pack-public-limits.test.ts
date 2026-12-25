// ADR-034 §4.1, the public pack route with the database and the builder stubbed: a pack over a limit
// of its list is `413 pack_too_large` (never built in part), the problem names no `instance` (the
// public id is a bearer link) and is never stored; a failing read is the generic 500 and the log line
// holds neither the public id nor the driver's message. No tenant data is read (stubs): the
// two-tenant behaviour is in evidence-pack-routes.pg.test.ts.
import { describe, expect, it, vi } from "vitest";

const ORG = "11111111-1111-4111-8111-111111111111";
const ACTION = "22222222-2222-4222-8222-222222222222";

const mode = {
  v: "large" as "large" | "read_fails" | "request_fails" | "key_revoked" | "not_queued",
};
vi.mock("@levyrail/db", async (orig) => ({
  ...(await orig<typeof import("@levyrail/db")>()),
  findPublicReceiptAction: () => Promise.resolve({ orgId: ORG, actionId: ACTION }),
  withOrgSnapshot: (_db: unknown, _org: string, fn: (tx: unknown) => Promise<unknown>) => fn({}),
  withOrg: (_db: unknown, _org: string, fn: (tx: unknown) => Promise<unknown>) => fn({}),
  latestEvidencePack: () => {
    if (mode.v === "read_fails")
      return Promise.reject(new Error("select ... where public_id = 'SECRETPUBLICID12345678'"));
    return Promise.resolve(null);
  },
  requestEvidencePack: () =>
    mode.v === "request_fails"
      ? Promise.reject(new Error("insert ... SECRETPUBLICID12345678"))
      : Promise.resolve(mode.v !== "not_queued"),
}));
vi.mock("@levyrail/pack-reader", async (orig) => {
  const real = await orig<typeof import("@levyrail/pack-reader")>();
  return {
    ...real,
    // A key the pack names is revoked: the reader refuses with the kid (public, but never said).
    readActionPack: () =>
      mode.v === "key_revoked"
        ? Promise.reject(new real.RevokedKeyError("kid-secret-revoked-0001"))
        : Promise.resolve({}),
  };
});
vi.mock("@levyrail/evidence-pack", async (orig) => {
  const real = await orig<typeof import("@levyrail/evidence-pack")>();
  return {
    ...real,
    servePack: () => {
      if (mode.v === "request_fails" || mode.v === "not_queued")
        return { zip: new Uint8Array([80, 75]), current: false };
      throw new real.PackTooLargeError("the pack is over 25 MiB");
    },
  };
});

import { createApp } from "../src/index.js";

const ID = "SECRETPUBLICID12345678";
const app = (logged: string[]) =>
  createApp({
    db: {} as never,
    apiKey: { pepper: "p".repeat(32) },
    receiptIssuer: "https://api.limits.example",
    logger: { error: (m: string) => logged.push(m) },
  });

describe("the public evidence pack route, limits and failures", () => {
  it("a pack over a limit is 413 pack_too_large, no instance, not stored", async () => {
    mode.v = "large";
    const r = await app([]).request(`/public/receipts/${ID}/evidence-pack`);
    expect(r.status).toBe(413);
    expect(r.headers.get("Cache-Control")).toBe("no-store");
    const text = await r.text();
    expect(JSON.parse(text)).toMatchObject({ code: "pack_too_large", status: 413 });
    expect(text).not.toContain("instance");
    expect(text).not.toContain(ID);
  });

  it("a failing read is the generic 500; the log holds neither the id nor the driver's text", async () => {
    mode.v = "read_fails";
    const logged: string[] = [];
    const r = await app(logged).request(`/public/receipts/${ID}/evidence-pack`);
    expect(r.status).toBe(500);
    const text = await r.text();
    expect(text).not.toContain(ID);
    expect(text).not.toContain("instance");
    expect(logged.length).toBeGreaterThan(0);
    for (const line of logged) {
      expect(line).not.toContain(ID);
      expect(line).not.toContain("SECRET");
    }
  });

  it("a failed signing request is not the answer: the unsigned pack is still 200, nothing of the id is logged", async () => {
    mode.v = "request_fails";
    const logged: string[] = [];
    const r = await app(logged).request(`/public/receipts/${ID}/evidence-pack`);
    expect(r.status).toBe(200);
    expect(r.headers.get("Content-Disposition")).toBe(
      `attachment; filename="levyrail-evidence-${ID}.zip"`,
    );
    expect(r.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(r.headers.get("Cache-Control")).toBe("no-store");
    expect(logged).toHaveLength(1);
    expect(logged[0]).not.toContain("SECRET");
  });

  it("a revoked key the pack names is 503 with Retry-After and no store, naming neither the id nor the kid; the generic 500 is not used", async () => {
    mode.v = "key_revoked";
    const logged: string[] = [];
    const r = await app(logged).request(`/public/receipts/${ID}/evidence-pack`);
    expect(r.status).toBe(503);
    expect(r.headers.get("Retry-After")).toBe("60");
    expect(r.headers.get("Cache-Control")).toBe("no-store");
    const text = await r.text();
    expect(JSON.parse(text)).toMatchObject({ code: "service_unavailable", status: 503 });
    for (const out of [text, ...logged]) {
      expect(out).not.toContain(ID);
      expect(out).not.toContain("kid-secret");
      expect(out).not.toContain("instance");
    }
    expect(logged).toHaveLength(1);
  });

  it("a list that is never signed (the database says nothing is queued: a sandbox, an open execution, a verification still reading, an erased org) still gives the unsigned pack: 200, no error, nothing logged", async () => {
    mode.v = "not_queued";
    const logged: string[] = [];
    const r = await app(logged).request(`/public/receipts/${ID}/evidence-pack`);
    expect(r.status).toBe(200);
    expect(r.headers.get("Content-Type")).toBe("application/zip");
    expect(r.headers.get("Cache-Control")).toBe("no-store");
    expect(logged).toEqual([]);
  });
});
