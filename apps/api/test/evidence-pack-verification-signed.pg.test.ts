// REAL POSTGRES, ADR-034 §4.1, §4.2: a stored, signed list of a verification's pack is served only while
// the rows still give exactly that list. Two tenants (A, B), one decided verification each. A stored list
// that matches its rows is served with its `manifest.jws` and `summary.pdf` and queues nothing; a list that
// no longer matches (one row changed) is served unsigned and a new signature is queued; a list signed by a
// key that was revoked later is not served, and the pack is no `503`: the unsigned pack is served and a new
// list is queued. The stored rows are staged by the owner (the worker's signing is tested in apps/worker).
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApiKey, withOrgSnapshot } from "@levyrail/db";
import { type PackOf, signedPackList } from "@levyrail/evidence-pack";
import { readVerificationPack } from "@levyrail/pack-reader";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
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

const ISS = "https://api.pack-ver-signed.example";
const PDF = Buffer.from("%PDF-1.4 the summary");
const KEY_A = Buffer.alloc(32, 0x31);
const KEY_B = Buffer.alloc(32, 0x32);
const kidOf = (raw: Buffer) =>
  `lr-202612-${createHash("sha256").update(raw).digest("hex").slice(0, 8)}`;
const [KID_A, KID_B] = [kidOf(KEY_A), kidOf(KEY_B)];

const names = (bytes: Buffer): string[] => {
  const dir = mkdtempSync(join(tmpdir(), "pack-ver-signed-"));
  const at = join(dir, "p.zip");
  writeFileSync(at, bytes);
  const out = execFileSync("unzip", ["-Z1", at]).toString().split("\n").filter(Boolean);
  rmSync(dir, { recursive: true, force: true });
  return out;
};

describePg("a stored, signed list of a verification's evidence pack (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: ReturnType<typeof createApp>;
  let w: ReturnType<typeof verificationWorld>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    w = verificationWorld(pgx, "Vs");
    await pgx.adminPool.query("select add_receipt_signing_key($1, $2, $3)", [KID_A, KEY_A, ISS]);
    // A second key of the same issuer activates a day later (0114); it is revoked in the second test.
    await pgx.adminPool.query(
      "select add_receipt_signing_key($1, $2, $3, now() + interval '25 hours')",
      [KID_B, KEY_B, ISS],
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
  const world = async () => {
    const [a, b]: [Org, Org] = await w.pair();
    const mk = async (t: Org) => ({
      t,
      id: await decidedVerification(pgx, w, t),
      key: (
        await createApiKey(pgx.admin, t.org, ["receipts:read"], {
          pepper: PEPPER,
          agentId: t.agent,
        })
      ).key,
    });
    return { a: await mk(a), b: await mk(b) };
  };
  type Side = Awaited<ReturnType<typeof world>>["a"];

  /** The list the rows give now, as the route reads it; `tweak` changes the receipt it names. */
  const stage = async (s: Side, kid: string, tweak = false) => {
    const of = { kind: "verification", receiptId: s.id, audience: "private_withheld" } as PackOf & {
      kind: "verification";
    };
    const content = await withOrgSnapshot(pgx.app, s.t.org, (tx) =>
      readVerificationPack(tx, of, { agentId: s.t.agent }, { issuer: ISS }, kid),
    );
    if (content === null) throw new Error("no pack");
    const changed = tweak
      ? { ...content, receipt: { ...(content.receipt as object), tweaked: true } }
      : content;
    const list = signedPackList(of, changed, PDF);
    const payload = Buffer.from(
      JSON.stringify({ ...list.signs, iss: ISS, schema: "levyrail.evidence_pack.v1" }),
    );
    // Setup only, with the append-only triggers off for this transaction.
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(sql`delete from evidence_pack_sign_jobs where org_id = ${s.t.org}::uuid`);
      await tx.execute(sql`insert into evidence_packs
        (id, org_id, verification_id, audience, manifest, summary_pdf, kid, payload, payload_sha256, signature, signed_at)
        values (${randomUUID()}::uuid, ${s.t.org}::uuid, ${s.id}::uuid, 'private_withheld',
                ${Buffer.from(list.manifest)}, ${PDF}, ${kid}, ${payload},
                ${createHash("sha256").update(payload).digest()}, ${Buffer.alloc(64, 1)}, now() - interval '1 hour')`);
    });
    expect(await jobsOf(s.t.org)).toBe(0);
  };
  const download = async (s: Side) => {
    const r = await app.request(`/v1/verifications/${s.id}/evidence-pack`, {
      headers: { Authorization: `Bearer ${s.key}` },
    });
    expect(r.status).toBe(200);
    return names(Buffer.from(await r.arrayBuffer()));
  };

  it("a list that matches its rows is served signed with its summary and queues nothing; one row changed, it is unsigned and a new list is queued; the other tenant is untouched", async () => {
    const { a, b } = await world();
    // Signed by the second key: `jwks.json` lists it, so the reader must be told the list's key.
    await stage(a, KID_B);
    await stage(b, KID_B);
    const signed = await download(a);
    expect(signed).toContain("manifest.jws");
    expect(signed).toContain("summary.pdf");
    expect(await jobsOf(a.t.org)).toBe(0);
    expect(await jobsOf(b.t.org)).toBe(0);

    await stage(a, KID_B, true);
    await clearPackJobs(pgx, b.t.org);
    const unsigned = await download(a);
    expect(unsigned).not.toContain("manifest.jws");
    expect(unsigned).not.toContain("summary.pdf");
    expect(await jobsOf(a.t.org)).toBeGreaterThan(0);
    expect(await jobsOf(b.t.org)).toBe(0);
  });

  it("a list signed by a key that was revoked later is not served and is no 503: the unsigned pack is served and a new list is queued", async () => {
    const { a, b } = await world();
    await stage(a, KID_B);
    await stage(b, KID_B);
    await pgx.adminPool.query("select revoke_receipt_signing_key($1, 'other')", [KID_B]);
    for (const s of [a, b]) {
      await clearPackJobs(pgx, a.t.org);
      await clearPackJobs(pgx, b.t.org);
      const files = await download(s);
      expect(files).not.toContain("manifest.jws");
      expect(files).not.toContain("summary.pdf");
      expect(await jobsOf(s.t.org)).toBeGreaterThan(0);
      expect(await jobsOf(s === a ? b.t.org : a.t.org)).toBe(0);
    }
  });
});
