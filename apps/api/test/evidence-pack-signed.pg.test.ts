// REAL POSTGRES, ADR-034 §4.1, §4.2: a stored, signed list is served only while the rows still give
// exactly that list. Two tenants (A, B), one action each. A stored list that matches its rows is served
// with its `manifest.jws` and `summary.pdf` and queues nothing, on the private and on the public route; a
// list that no longer matches (one row changed) is served unsigned and a new signature is queued; a
// list signed by a key that was revoked later is not served, and the pack is no `503`: the receipt's own
// signatures use a good key, so the unsigned pack is served and a new list is queued (#1401).
// The stored rows are staged by the owner (the worker's signing is tested in apps/worker).
import { createHash, randomUUID } from "node:crypto";
import {
  createApiKey,
  latestEvidencePack,
  setReceiptPublication,
  withOrg,
  withOrgSnapshot,
} from "@levyrail/db";
import { type PackOf, signedPackList } from "@levyrail/evidence-pack";
import { readActionPack } from "@levyrail/pack-reader";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { delegatedTenant } from "../../../packages/db/test/delegated-fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import { createApp } from "../src/index.js";
import { PEPPER } from "./actions-harness.js";
import { verifiedAction } from "./verified-action.js";

const ISS = "https://api.pack-signed.example";
const KID = "lr-202612-02d449a3";
const PDF = Buffer.from("%PDF-1.4 the summary");
const keyOf = (raw: Buffer) =>
  `lr-202612-${createHash("sha256").update(raw).digest("hex").slice(0, 8)}`;
const OLD_RAW = Buffer.alloc(32, 0x22);
const OLD_KID = keyOf(OLD_RAW);

const names = (bytes: Buffer): string[] => {
  const dir = mkdtempSync(join(tmpdir(), "pack-signed-"));
  const at = join(dir, "p.zip");
  writeFileSync(at, bytes);
  const out = execFileSync("unzip", ["-Z1", at]).toString().split("\n").filter(Boolean);
  rmSync(dir, { recursive: true, force: true });
  return out;
};

describePg("a stored, signed list of an evidence pack (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    await pgx.adminPool.query("select add_receipt_signing_key($1, $2, $3)", [
      KID,
      Buffer.alloc(32, 0x11),
      ISS,
    ]);
    // A second key of the same issuer activates a day later (0114); it is revoked in the second test.
    await pgx.adminPool.query(
      "select add_receipt_signing_key($1, $2, $3, now() + interval '25 hours')",
      [OLD_KID, OLD_RAW, ISS],
    );
    app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      receiptIssuer: ISS,
      verifyHashKey: new Uint8Array(32).fill(7),
    });
  });
  afterAll(async () => {
    await pgx.close();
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
  const clearJobs = (org: string) =>
    pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(sql`delete from evidence_pack_sign_jobs where org_id = ${org}::uuid`);
    });
  const world = async (name: string) => {
    const t = await delegatedTenant(pgx, name, 1_000_000n);
    const action = await verifiedAction(pgx, app, t, KID);
    const key = (
      await createApiKey(pgx.admin, t.org, ["receipts:read"], { pepper: PEPPER, agentId: t.agent })
    ).key;
    const published = await withOrg(pgx.app, t.org, (tx) =>
      setReceiptPublication(tx, { actionId: action, userId: t.user, public: true }),
    );
    return { ...t, action, key, publicId: published.publicId ?? "" };
  };
  type World = Awaited<ReturnType<typeof world>>;

  /** The list the rows give now, as the route reads it; `tweak` changes the receipt it names. */
  const stage = async (w: World, audience: PackOf["audience"], kid: string, tweak = false) => {
    const of = { kind: "action", receiptId: w.action, audience } as const;
    const content = await withOrgSnapshot(pgx.app, w.org, (tx) =>
      readActionPack(tx, of, { issuer: ISS, currency: "USD" }, kid),
    );
    if (content === null) throw new Error("no pack");
    const changed = tweak
      ? { ...content, receipt: { ...(content.receipt as object), tweaked: true } }
      : content;
    const list = signedPackList(of, changed, PDF);
    // What the signer signs: the list's own claims, with the issuer and schema (the signature is not read here).
    const payload = Buffer.from(
      JSON.stringify({ ...list.signs, iss: ISS, schema: "levyrail.evidence_pack.v1" }),
    );
    // Setup only, with the append-only triggers off for this transaction.
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(sql`delete from evidence_pack_sign_jobs where org_id = ${w.org}::uuid`);
      await tx.execute(sql`insert into evidence_packs
        (id, org_id, action_id, audience, manifest, summary_pdf, kid, payload, payload_sha256, signature, signed_at)
        values (${randomUUID()}::uuid, ${w.org}::uuid, ${w.action}::uuid, ${audience},
                ${Buffer.from(list.manifest)}, ${PDF}, ${kid}, ${payload},
                ${createHash("sha256").update(payload).digest()}, ${Buffer.alloc(64, 1)}, now() - interval '1 hour')`);
    });
    expect(await jobsOf(w.org)).toBe(0);
  };
  const privatePack = (w: World) =>
    app.request(`/v1/actions/${w.action}/evidence-pack`, {
      headers: { Authorization: `Bearer ${w.key}` },
    });
  const publicPack = (w: World) => app.request(`/public/receipts/${w.publicId}/evidence-pack`);
  const served = async (r: Response) => {
    expect(r.status).toBe(200);
    return names(Buffer.from(await r.arrayBuffer()));
  };

  it("a list that matches its rows is served signed with its summary and queues nothing; one row changed, it is unsigned and a new list is queued; the other tenant is untouched", async () => {
    const a = await world("SgA");
    const b = await world("SgB");
    // The agent key reads `private_withheld`; the public route reads `public`.
    for (const [audience, get] of [
      ["private_withheld", privatePack],
      ["public", publicPack],
    ] as const) {
      // Signed by the second key: `jwks.json` lists it, so the reader must be told the list's key.
      await stage(a, audience, OLD_KID);
      await stage(b, audience, OLD_KID);
      const bBefore = await jobsOf(b.org);
      const files = await served(await get(a));
      expect(files).toContain("manifest.jws");
      expect(files).toContain("summary.pdf");
      expect(await jobsOf(a.org)).toBe(0);
      // The stored list of A's receipt is not read for B's.
      expect(await withOrg(pgx.app, b.org, (tx) => latestEvidencePack(tx, { kind: "action", receiptId: a.action, audience }))).toBeNull(); // prettier-ignore
      expect(await jobsOf(b.org)).toBe(bBefore);

      // One row changed since the list was signed: the stored list is not served and a new one is queued.
      await stage(a, audience, OLD_KID, true);
      const unsigned = await served(await get(a));
      expect(unsigned).not.toContain("manifest.jws");
      expect(unsigned).not.toContain("summary.pdf");
      expect(await jobsOf(a.org)).toBeGreaterThan(0);
      expect(await jobsOf(b.org)).toBe(bBefore);
    }
  });

  it("a list whose rebuild was given up is served unsigned, without its old summary, and a new list is queued", async () => {
    const a = await world("SgE");
    const b = await world("SgF");
    for (const [audience, get] of [
      ["private_withheld", privatePack],
      ["public", publicPack],
    ] as const) {
      for (const w of [a, b]) await stage(w, audience, OLD_KID);
      // The change was only in the PDF, so the files still match; its job lapsed ten times (0177).
      await pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`set local session_replication_role = replica`);
        await tx.execute(sql`insert into evidence_pack_sign_jobs
          (id, org_id, action_id, audience, status, run_after, claims, lapses, created_at)
          values (gen_random_uuid(), ${a.org}::uuid, ${a.action}::uuid, ${audience}, 'cancelled', now(), 10, 10, now())`);
      });
      const files = await served(await get(a));
      expect(files).not.toContain("manifest.jws");
      expect(files).not.toContain("summary.pdf");
      expect(await jobsOf(a.org)).toBeGreaterThan(1);
      expect(await served(await get(b))).toContain("manifest.jws");
      expect(await jobsOf(b.org)).toBe(0);
    }
  });

  it("a list signed by a key that was revoked later is not served and is no 503: the unsigned pack is served and a new list is queued", async () => {
    const a = await world("SgC");
    const b = await world("SgD");
    for (const w of [a, b])
      for (const audience of ["private_withheld", "public"] as const)
        await stage(w, audience, OLD_KID);
    await pgx.adminPool.query("select revoke_receipt_signing_key($1, 'other')", [OLD_KID]);
    for (const w of [a, b])
      for (const get of [privatePack, publicPack]) {
        await clearJobs(w.org);
        const files = await served(await get(w));
        expect(files).not.toContain("manifest.jws");
        expect(files).not.toContain("summary.pdf");
        // The new list is asked for, in the receipt's own org.
        expect(await jobsOf(w.org)).toBeGreaterThan(0);
      }
  });
});
