// REAL POSTGRES (the reader and the builder are wrapped): the failures of
// `GET /v1/verifications/{id}/evidence-pack` (ADR-034 §4.1). Two tenants (A, B), each with a decided
// verification. A key the pack names that is revoked is `503` with `Retry-After: 60`, never stored, naming
// neither the kid nor the id; a pack over its limit is `413`, never stored; a stored list signed by a key
// that was revoked later is read again without it: the unsigned pack is served and a new list queued.
// Whatever the failure, another org's id and an unknown id are the generic 404 (the reader finds nothing
// before it reads a key or builds a file), so the failure never says that the verification exists.
import { createApiKey } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

const mode = { v: "none" as "none" | "revoked" | "large" | "stored_revoked" };
const reads: (string | null)[] = [];

vi.mock("@levyrail/pack-reader", async (orig) => {
  const real = await orig<typeof import("@levyrail/pack-reader")>();
  return {
    ...real,
    readVerificationPack: async (
      ...args: Parameters<typeof real.readVerificationPack>
    ): ReturnType<typeof real.readVerificationPack> => {
      const listKid = args[4];
      reads.push(listKid);
      // The stored list's key is revoked: refused before anything else (the key is fictional).
      if (mode.v === "stored_revoked" && listKid !== null) throw new real.RevokedKeyError(listKid);
      // The real reader first: a verification the caller may not read is null, and no key is touched.
      const content = await real.readVerificationPack(...args);
      if (content === null) return null;
      if (mode.v === "revoked") throw new real.RevokedKeyError("lr-202612-secretkid0");
      return content;
    },
  };
});
vi.mock("@levyrail/evidence-pack", async (orig) => {
  const real = await orig<typeof import("@levyrail/evidence-pack")>();
  return {
    ...real,
    servePack: (...args: Parameters<typeof real.servePack>) => {
      if (mode.v === "large") throw new real.PackTooLargeError("the pack is over 25 MiB");
      return real.servePack(...args);
    },
  };
});
vi.mock("@levyrail/db", async (orig) => {
  const real = await orig<typeof import("@levyrail/db")>();
  return {
    ...real,
    // A stored list whose key (a revoked one) the reader refuses; it never matches the rows.
    latestEvidencePack: async (...args: Parameters<typeof real.latestEvidencePack>) => {
      if (mode.v !== "stored_revoked") return real.latestEvidencePack(...args);
      return {
        manifest: new Uint8Array([123, 125]),
        jws: "a.b.c",
        summaryPdf: new Uint8Array([37]),
        pending: false,
        kid: "lr-202612-storedkid0",
        payload: new Uint8Array([123, 125]),
        signature: new Uint8Array(64),
        signedAt: new Date(),
      };
    },
  };
});

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import { type Org, verificationWorld } from "../../../packages/db/test/verification-fixtures.js";
import { createApp } from "../src/index.js";
import { PEPPER } from "./actions-harness.js";
import { clearPackJobs, decidedVerification } from "./verification-decided.js";

const ISS = "https://api.pack-verification-errors.example";

describePg("the failures of the evidence pack route of a verification (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: ReturnType<typeof createApp>;
  let w: ReturnType<typeof verificationWorld>;
  const logged: string[] = [];

  beforeAll(async () => {
    pgx = await freshPostgres();
    w = verificationWorld(pgx, "Ee");
    app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      receiptIssuer: ISS,
      verifyHashKey: new Uint8Array(32).fill(7),
      logger: { error: (m: string) => logged.push(m) },
    });
  });
  afterAll(async () => {
    await pgx.close();
  });
  beforeEach(() => {
    mode.v = "none";
    reads.length = 0;
    logged.length = 0;
  });

  const keyOf = async (t: Org) =>
    (await createApiKey(pgx.admin, t.org, ["receipts:read"], { pepper: PEPPER, agentId: t.agent }))
      .key;
  const get = (id: string, key: string) =>
    app.request(`/v1/verifications/${id}/evidence-pack`, {
      headers: { Authorization: `Bearer ${key}` },
    });
  const jobsOf = async (org: string) =>
    Number(
      (
        await queryRows<{ n: string }>(
          pgx.admin,
          sql`select count(*)::text as n from evidence_pack_sign_jobs where org_id = ${org}::uuid`,
        )
      )[0]?.n,
    );
  const names = (bytes: Buffer): string[] => {
    const dir = mkdtempSync(join(tmpdir(), "pack-ver-err-"));
    const at = join(dir, "p.zip");
    writeFileSync(at, bytes);
    const out = execFileSync("unzip", ["-Z1", at]).toString().split("\n").filter(Boolean);
    rmSync(dir, { recursive: true, force: true });
    return out;
  };
  const world = async () => {
    const [a, b]: [Org, Org] = await w.pair();
    return {
      a,
      b,
      ida: await decidedVerification(pgx, w, a),
      idb: await decidedVerification(pgx, w, b),
      ka: await keyOf(a),
      kb: await keyOf(b),
    };
  };

  it("a revoked key the pack names is 503 with Retry-After and no store, naming neither the kid nor the id; the other tenant's id stays the 404", async () => {
    const { ida, idb, ka, kb } = await world();
    mode.v = "revoked";
    for (const [id, key] of [
      [ida, ka],
      [idb, kb],
    ] as const) {
      const r = await get(id, key);
      expect(r.status).toBe(503);
      expect(r.headers.get("Retry-After")).toBe("60");
      expect(r.headers.get("Cache-Control")).toBe("no-store");
      const text = await r.text();
      expect(JSON.parse(text)).toMatchObject({ code: "service_unavailable", status: 503 });
      for (const out of [text, ...logged]) {
        expect(out).not.toContain("secretkid");
        expect(out).not.toContain(id);
      }
    }
    // A's key on B's verification: the reader finds nothing, so it is the 404 and never the 503.
    expect((await get(idb, ka)).status).toBe(404);
  });

  it("a pack over its limit is 413 and not stored; the other tenant's id stays the 404", async () => {
    const { ida, idb, ka } = await world();
    mode.v = "large";
    const r = await get(ida, ka);
    expect(r.status).toBe(413);
    expect(r.headers.get("Cache-Control")).toBe("no-store");
    expect(r.headers.get("Content-Disposition")).toBeNull();
    expect(JSON.parse(await r.text())).toMatchObject({ code: "pack_too_large", status: 413 });
    expect((await get(idb, ka)).status).toBe(404);
  });

  it("a stored list signed by a key revoked later is read again without it: the unsigned pack is served and a new list is queued, in the verification's own org", async () => {
    const { a, b, ida, idb, ka, kb } = await world();
    mode.v = "stored_revoked";
    for (const [t, id, key] of [
      [a, ida, ka],
      [b, idb, kb],
    ] as const) {
      await clearPackJobs(pgx, a.org);
      await clearPackJobs(pgx, b.org);
      reads.length = 0;
      const r = await get(id, key);
      expect(r.status).toBe(200);
      const files = names(Buffer.from(await r.arrayBuffer()));
      expect(files).not.toContain("manifest.jws");
      expect(files).not.toContain("summary.pdf");
      // The list's key first, then once more without it.
      expect(reads).toEqual(["lr-202612-storedkid0", null]);
      expect(await jobsOf(t.org)).toBeGreaterThan(0);
      expect(await jobsOf(t === a ? b.org : a.org)).toBe(0);
    }
  });
});
