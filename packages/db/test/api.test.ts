import { requestFingerprint } from "@levyrail/contracts";
import type { PGlite } from "@electric-sql/pglite";
import { beforeAll, describe, expect, it } from "vitest";
import {
  ApiKeyError,
  type Db,
  apiKeyEvents,
  apiKeys,
  beginIdempotent,
  completeIdempotent,
  createApiKey,
  purgeExpiredIdempotency,
  revokeApiKey,
  withOrg,
  verifyApiKey,
} from "../src/index.js";
import { createOrg } from "./fixtures.js";
import { freshPglite } from "./pglite.js";

const pepper = "test-pepper-test-pepper-test-pepper-0123";
let db: Db;
let client: PGlite;
let A = "";
let B = "";

beforeAll(async () => {
  ({ db, client } = await freshPglite());
  A = await createOrg(db, "A");
  B = await createOrg(db, "B");
});

const rejection = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (e) {
    return e instanceof ApiKeyError ? e.reason : "other";
  }
  return "accepted";
};

describe("API keys", () => {
  it("creates a key once, stores only its HMAC, and verifies it", async () => {
    const k = await createApiKey(db, A, ["actions:write", "receipts:read"], { pepper });
    expect(k.key).toMatch(/^lr_test_[0-9a-z]{8}_[A-Za-z0-9_-]{43}$/);
    const [row] = await db.select().from(apiKeys);
    expect(JSON.stringify(row)).not.toContain(k.key.slice(k.prefix.length + 1));
    const v = await verifyApiKey(db, k.key, { pepper });
    expect(v).toEqual({ orgId: A, keyId: k.id, scopes: ["actions:write", "receipts:read"] });
  });

  it("one wrong character, a wrong pepper, junk and unknown prefixes are all rejected", async () => {
    const k = await createApiKey(db, A, ["actions:write"], { pepper, mode: "live" });
    expect(k.prefix).toMatch(/^lr_live_/);
    const last = k.key.at(-1) === "A" ? "B" : "A";
    expect(await rejection(verifyApiKey(db, k.key.slice(0, -1) + last, { pepper }))).toBe(
      "bad_secret",
    );
    expect(await rejection(verifyApiKey(db, k.key, { pepper: pepper + "x" }))).toBe("bad_secret");
    expect(await rejection(verifyApiKey(db, "nonsense", { pepper }))).toBe("malformed");
    expect(
      await rejection(verifyApiKey(db, `lr_test_zzzzzzzz_${"a".repeat(43)}`, { pepper })),
    ).toBe("unknown");
  });

  it("a revoked key is rejected and the revocation is logged once", async () => {
    const k = await createApiKey(db, B, ["actions:read"], { pepper });
    // set-up: revoked in the key's own org's session, as the API does (0155)
    expect(
      await withOrg(db, B, (tx) => revokeApiKey(tx, k.id, new Date("2026-11-19T10:00:00Z"))),
    ).toBe("revoked");
    expect(await withOrg(db, B, (tx) => revokeApiKey(tx, k.id))).toBe("already_revoked");
    expect(await rejection(verifyApiKey(db, k.key, { pepper }))).toBe("revoked");
    const events = await db.select().from(apiKeyEvents);
    expect(events.filter((e) => e.apiKeyId === k.id)).toHaveLength(1);
  });

  it("a key authenticates its own org only", async () => {
    const a = await createApiKey(db, A, ["actions:write"], { pepper });
    const b = await createApiKey(db, B, ["actions:write"], { pepper });
    expect((await verifyApiKey(db, a.key, { pepper })).orgId).toBe(A);
    expect((await verifyApiKey(db, b.key, { pepper })).orgId).toBe(B);
  });

  it("refuses empty scopes, unknown scopes and a missing or short pepper", async () => {
    await expect(createApiKey(db, A, [], { pepper })).rejects.toThrow(/scope/);
    await expect(createApiKey(db, A, ["admin" as "actions:write"], { pepper })).rejects.toThrow();
    await expect(createApiKey(db, A, ["actions:write"], { pepper: "short" })).rejects.toThrow(
      /PEPPER/,
    );
  });

  it("the table allows nothing but the revocation", async () => {
    await expect(client.query("delete from api_keys")).rejects.toThrow(/append-only/);
    await expect(client.query("update api_keys set scopes = '{actions:write}'")).rejects.toThrow(
      /revocation/,
    );
    await expect(client.query("update api_keys set revoked_at = now()")).rejects.toThrow(
      /revocation/,
    );
  });
});

describe("Idempotency-Key", () => {
  const t0 = new Date("2026-11-19T10:00:00Z");
  const fp = requestFingerprint("POST", "/v1/quotes", { a: 1 });

  it("new, then in_flight, then replay after completion", async () => {
    expect(await beginIdempotent(db, A, "k1", "post", "/v1/quotes", fp, t0)).toEqual({
      outcome: "new",
    });
    const second = await beginIdempotent(db, A, "k1", "POST", "/v1/quotes", fp, t0);
    expect(second.outcome).toBe("in_flight");
    await completeIdempotent(db, A, "k1", 201, { id: "qt_1" });
    expect(await beginIdempotent(db, A, "k1", "POST", "/v1/quotes", fp, t0)).toEqual({
      outcome: "replay",
      responseStatus: 201,
      responseBody: { id: "qt_1" },
    });
    await expect(completeIdempotent(db, A, "k1", 200, {})).rejects.toThrow(/in-flight/);
  });

  it("the same key with another body is a mismatch; another org has its own keys", async () => {
    await beginIdempotent(db, A, "k2", "POST", "/v1/quotes", fp, t0);
    const other = requestFingerprint("POST", "/v1/quotes", { a: 2 });
    expect((await beginIdempotent(db, A, "k2", "POST", "/v1/quotes", other, t0)).outcome).toBe(
      "mismatch",
    );
    expect((await beginIdempotent(db, B, "k2", "POST", "/v1/quotes", other, t0)).outcome).toBe(
      "new",
    );
  });

  it("an expired key can be used again, and purge removes only the expired", async () => {
    await beginIdempotent(db, A, "k3", "POST", "/v1/quotes", fp, t0);
    await completeIdempotent(db, A, "k3", 200, { ok: true });
    const later = new Date(t0.getTime() + 24 * 3_600_000);
    const other = requestFingerprint("POST", "/v1/quotes", { a: 3 });
    expect(await beginIdempotent(db, A, "k3", "POST", "/v1/other", other, later)).toEqual({
      outcome: "new",
    });
    expect(await purgeExpiredIdempotency(db, later)).toBeGreaterThanOrEqual(2);
    expect((await beginIdempotent(db, A, "k3", "POST", "/v1/other", other, later)).outcome).toBe(
      "in_flight",
    );
  });

  it("refuses a TTL under 24 hours", async () => {
    await expect(
      beginIdempotent(db, A, "k4", "POST", "/p", fp, t0, 23 * 3_600_000),
    ).rejects.toThrow(/24h/);
  });
});
