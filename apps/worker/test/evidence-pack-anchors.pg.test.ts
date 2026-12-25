// REAL POSTGRES: a day's batch built by the worker, then the packs of its receipts (ADR-034 §4.2, ADR-023
// §4.1): the receipt's and its confirmation's places are in the pack, and the open verifier proves both from
// the pack alone. Two tenants, whose leaves are in the same tree.
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import {
  type AnchorEntry,
  anchorBatchInput,
  claimEvidencePackSignJobs,
  latestEvidencePack,
  recordAnchorBatch,
  setReceiptPublication,
  withOrg,
  withOrgSnapshot,
} from "@levyrail/db";
import { servePack } from "@levyrail/evidence-pack";
import { readActionPack } from "@levyrail/pack-reader";
import { verifyAnchorProof, verifyEvidencePackProofs } from "@levyrail/sdk";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createApp } from "../../api/src/index.js";
import { PEPPER } from "../../api/test/actions-harness.js";
import { verifiedAction } from "../../api/test/verified-action.js";
import { type DelegatedTenant, delegatedTenant } from "../../../packages/db/test/delegated-fixtures.js"; // prettier-ignore
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "../../../packages/db/test/pg.js"; // prettier-ignore
import { readPdf } from "../../../packages/pack-summary/test/read-pdf.js";
import { buildAnchorTree } from "../src/anchor-tree.js";
import { packBuilder } from "../src/evidence-pack-builder.js";
import { runEvidencePackSign } from "../src/evidence-pack-sign-job.js";
import { SigningGate, readSigningConfig } from "../src/receipt-signing.js";

const ISS = "https://api.pack-anchors.example";
const BASE = "eip155:8453";
const SETTINGS = { issuer: ISS, currency: "USD" };
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const raw = Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url");
const kid = `lr-202612-${createHash("sha256").update(raw).digest("hex").slice(0, 8)}`;
const jwks = { issuer: ISS, keys: [{ kty: "OKP", crv: "Ed25519", alg: "EdDSA", kid, x: raw.toString("base64url"), status: "active" }] }; // prettier-ignore
const pkcs8 = privateKey.export({ format: "der", type: "pkcs8" });
/** The stored signature of `payload` under the header of `typ` (ADR-018 §4), as the signer makes it. */
const signed = (typ: string, payload: Buffer): Buffer => {
  const header = Buffer.from(`{"alg":"EdDSA","kid":"${kid}","typ":"${typ}"}`);
  return sign(null, Buffer.from(`${header.toString("base64url")}.${payload.toString("base64url")}`), privateKey); // prettier-ignore
};

describePg("the anchors of an evidence pack (real Postgres)", () => {
  let pgx: FreshPostgres;
  let signing: { gate: SigningGate; log: (l: string) => void };
  let batch = "";
  const orgs: { t: DelegatedTenant; id: string; confirmation: string }[] = [];
  const daysAgo = (n: number) => sql`date_trunc('day', now(), 'UTC') - ${n} * interval '1 day'`;
  const setup = (q: ReturnType<typeof sql>) =>
    pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(q);
    });

  const bytes = async (q: ReturnType<typeof sql>) =>
    (await queryRows<{ p: Buffer }>(pgx.admin, q))[0]?.p ?? Buffer.alloc(0);
  /** The agency's confirmation of version 1, signed at `at`. */
  const confirm = async (t: DelegatedTenant, id: string, at: ReturnType<typeof sql>) => {
    const confirmation = randomUUID();
    await setup(sql`insert into receipt_confirmations (id, org_id, action_id, receipt_version, receipt_payload_sha256, party, user_id, confirmed_at)
      select ${confirmation}::uuid, ${t.org}::uuid, ${id}::uuid, 1, payload_sha256, 'agency', ${t.user}::uuid, ${at}
        from receipt_signatures where action_id = ${id}::uuid`);
    const said =
      await bytes(sql`select convert_to(receipt_jcs(confirmation_payload_core(${confirmation}::uuid)
        || jsonb_build_object('iss', ${ISS}::text)), 'UTF8') as p`);
    await setup(sql`insert into confirmation_signatures (id, org_id, confirmation_id, kid, payload, payload_sha256, signature, signed_at)
      values (gen_random_uuid(), ${t.org}::uuid, ${confirmation}::uuid, ${kid}, ${said}, sha256(${said}), ${signed("levyrail-confirmation+jws", said)}, ${at})`);
    return confirmation;
  };
  /** The oldest day that has no batch yet, as the build job reads and stores it. */
  const dayToBuild = async () => {
    const claim = { jobId: randomUUID(), claimToken: randomUUID() };
    await setup(sql`insert into receipt_anchor_jobs (id, kind, status, run_after, lease_until, claim_token, claims)
      values (${claim.jobId}::uuid, 'anchor_build', 'claimed', now(), now() + interval '10 minutes', ${claim.claimToken}::uuid, 1)`);
    const input = await anchorBatchInput(pgx.worker, claim);
    if (input === null) throw new Error("nothing to anchor");
    const record = () => recordAnchorBatch(pgx.worker, claim, { cutAt: input.cutAt, chains: [BASE], ...buildAnchorTree(input.rows) }); // prettier-ignore
    return { input, record };
  };

  beforeAll(async () => {
    pgx = await freshPostgres();
    await pgx.adminPool.query("select add_receipt_signing_key($1, $2, $3)", [kid, raw, ISS]);
    const config = readSigningConfig(
      { LEVYRAIL_RECEIPT_SIGNING_KEY: pkcs8.toString("base64"), LEVYRAIL_RECEIPT_SIGNING_KID: kid, LEVYRAIL_RECEIPT_ISSUER: ISS }, // prettier-ignore
      "production",
    );
    const gate = new SigningGate(config, () => undefined);
    expect(await gate.refresh(pgx.worker, new Date())).toBe(true);
    signing = { gate, log: () => undefined };
    const app = createApp({ db: pgx.app, apiKey: { pepper: PEPPER }, receiptIssuer: ISS });
    const day = daysAgo(2);
    for (const label of ["Pa one", "Pa two"]) {
      const t = await delegatedTenant(pgx, label, 1_000_000n);
      const id = await verifiedAction(pgx, app, t, null);
      const payload =
        await bytes(sql`select convert_to(receipt_jcs(receipt_payload_core(${id}::uuid)
        || jsonb_build_object('iss', ${ISS}::text, 'receipt_version', 1)), 'UTF8') as p`);
      await setup(sql`insert into receipt_signatures (id, org_id, action_id, receipt_version, kid, payload, payload_sha256, signature, basis_event_seq, basis_report_count, signed_at)
        values (gen_random_uuid(), ${t.org}::uuid, ${id}::uuid, 1, ${kid}, ${payload}, sha256(${payload}), ${signed("levyrail-receipt+jws", payload)}, 1, 0, ${day})`);
      const confirmation = await confirm(t, id, day);
      orgs.push({ t, id, confirmation });
    }
    const { input, record } = await dayToBuild();
    expect(input.rows.map((r) => r.kind).sort()).toEqual(["confirmation", "confirmation", "receipt", "receipt"]); // prettier-ignore
    batch = await record();
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** Signs what the batch queued for `o`, then serves its private pack as the API does. */
  const pack = async (o: (typeof orgs)[number]) => {
    const jobs = await claimEvidencePackSignJobs(pgx.worker, 100, 60);
    const builder = packBuilder({ ...SETTINGS, appOrigin: "https://app.pack-anchors.example" });
    for (const j of jobs) expect(await runEvidencePackSign(pgx.worker, signing, j, () => new Date(), builder)).toBe("signed"); // prettier-ignore
    const of = { kind: "action", receiptId: o.id, audience: "private" } as const;
    const { zip, current, pdf, content } = await withOrgSnapshot(pgx.app, o.t.org, async (tx) => {
      const stored = await latestEvidencePack(tx, of);
      const c = await readActionPack(tx, o.t.org, of, SETTINGS, stored?.kid ?? null);
      if (c === null || stored?.summaryPdf == null) throw new Error("no stored pack");
      return { ...servePack(of, c, stored), pdf: Buffer.from(stored.summaryPdf), content: c };
    });
    expect(current).toBe(true);
    const proofs = await verifyEvidencePackProofs(zip, jwks, { expectedKind: "action", expectedReceiptId: o.id, expectedIssuer: ISS }); // prettier-ignore
    expect(proofs.pack.result).toBe("valid");
    return { proofs, jobs, content, text: readPdf(pdf).pages.flat().join(" ") };
  };

  it("the batch asks for the packs; each proves its own two leaves, and neither names the other tenant's", async () => {
    let queued = 0;
    for (const [i, o] of orgs.entries()) {
      const { proofs, jobs, content, text } = await pack(o);
      queued += jobs.length;
      expect(proofs.anchors).toHaveLength(2);
      const [, ours] = proofs.anchors ?? [];
      expect(proofs.anchors?.map((a) => a.index)).toEqual([0, 1]);
      expect(proofs.anchors?.map((a) => a.confirmation_id)).toEqual([null, o.confirmation]);
      expect(ours?.period).toBe(content.anchors[0]?.period);
      expect(JSON.stringify(content.anchors)).not.toContain(orgs[1 - i]?.confirmation);
      expect(proofs.anchors?.map((a) => a.result)).toEqual(["included", "included"]);
      // one byte of a path changed, and the leaf is not in the tree
      const [entry] = content.anchors[0]?.entries as readonly AnchorEntry[];
      const [first = "", ...rest] = entry?.path ?? [];
      const path = [(first.startsWith("00") ? "01" : "00") + first.slice(2), ...rest];
      const jws = content.signatures[0] ?? "";
      expect((await verifyAnchorProof(jws, entry)).result).toBe("included");
      expect((await verifyAnchorProof(jws, { ...entry, path })).result).toBe("not_included");
      expect(proofs.confirmations).toMatchObject([{ confirmation_id: o.confirmation, verdict: { result: "valid" }, receipt_match: true }]); // prettier-ignore
      // built and not on the chain yet: the summary does not name Base
      expect(text).not.toContain("fingerprint");
    }
    // both receipts' lists, private and withheld: all of them asked for by the batch
    expect(queued).toBe(4);
  });

  it("confirmed again the day after: each day's file names its own leaves, and both days are proved", async () => {
    const [o] = orgs;
    if (o === undefined) throw new Error("no tenant");
    const later = await confirm(o.t, o.id, daysAgo(1));
    const { input, record } = await dayToBuild();
    expect(input.rows.map((r) => r.kind)).toEqual(["confirmation"]);
    await setup(sql`delete from evidence_pack_sign_jobs`);
    await record();
    const { proofs, content } = await pack(o);
    const named = content.anchors.map(({ period, entries }) => ({
      period,
      of: (entries as readonly AnchorEntry[]).map((e) => [e.period, "confirmation_id" in e ? e.confirmation_id : null]), // prettier-ignore
    }));
    const [first = "", second = ""] = content.anchors.map((a) => a.period);
    expect(first < second).toBe(true);
    expect(named).toEqual([
      { period: first, of: [[first, null], [first, o.confirmation]] }, // prettier-ignore
      { period: second, of: [[second, later]] },
    ]);
    expect(proofs.anchors?.map((a) => a.result)).toEqual(["included", "included", "included"]);
  });

  it("once the day is on Base the packs are asked for again, and the summary says so", async () => {
    const attempt = randomUUID();
    await setup(sql`insert into receipt_anchor_attempts (id, batch_id, chain, attempt, from_address, raw_tx, tx_id, nonce, made_by)
      values (${attempt}::uuid, ${batch}::uuid, ${BASE}, 1, ${`0x${"a".repeat(40)}`}, '\\x01', ${`0x${"b".repeat(64)}`}, 1, 'worker')`);
    await pgx.adminPool.query("alter table receipt_anchor_events enable always trigger evidence_packs_anchored"); // prettier-ignore
    await setup(sql`insert into receipt_anchor_events (id, batch_id, chain, seq, state, evidence, attempt_id, made_by)
      values (gen_random_uuid(), ${batch}::uuid, ${BASE}, 9, 'anchored', '{"block": 46000000, "block_time": "2098-12-31T23:00:00Z"}', ${attempt}::uuid, 'worker')`);
    const [o] = orgs;
    if (o === undefined) throw new Error("no tenant");
    const { proofs, jobs, content, text } = await pack(o);
    expect(jobs).toHaveLength(4);
    expect(proofs.anchors?.[0]?.result).toBe("included");
    expect(content.anchors[0]?.entries[0]).toMatchObject({ chains: [{ chain: BASE, status: "anchored", block: "46000000" }] }); // prettier-ignore
    expect(content.stateAsOf).toBe("2098-12-31T23:00:00.000Z");
    expect(text).toContain("fingerprint on Base");
  });

  it("the day's stamp asks for the packs again; the token is in them, and the summary names it", async () => {
    const [, o] = orgs;
    if (o === undefined) throw new Error("no tenant");
    expect((await pack(o)).text).not.toContain("time stamp");
    const token = Buffer.from("the token's DER");
    const job = randomUUID();
    await setup(
      sql`insert into receipt_anchor_jobs (id, kind, batch_id, status, run_after) values (${job}::uuid, 'anchor_timestamp', ${batch}::uuid, 'done', now())`,
    );
    await setup(sql`insert into receipt_anchor_timestamps (id, batch_id, attempt, nonce, job_id, outcome, token, token_sha256, gen_time, tsa, made_by)
      values (gen_random_uuid(), ${batch}::uuid, 1, '\\x0102030405060708', ${job}::uuid, 'stamped', ${token}, sha256(${token}), '2098-12-31T23:30:00.5Z', 'CN=Test TSA', 'worker')`);
    await pgx.adminPool.query("alter table receipt_anchor_timestamp_events enable always trigger evidence_packs_anchored"); // prettier-ignore
    await setup(sql`insert into receipt_anchor_timestamp_events (id, batch_id, seq, state, attempt, made_by)
      values (gen_random_uuid(), ${batch}::uuid, 1, 'stamped', 1, 'worker')`);
    const { proofs, jobs, content, text } = await pack(o);
    expect(jobs).toHaveLength(4);
    expect(proofs.not_checked).toContain(`anchors/${content.anchors[0]?.period ?? ""}.tst`);
    expect(Buffer.from(content.anchors[0]?.token ?? []).equals(token)).toBe(true);
    expect(content.stateAsOf).toBe("2098-12-31T23:30:00.500Z");
    expect(text).toContain("a time stamp on that fingerprint from Test TSA");
  });

  it("a public pack whose signature is withheld names no day either; the other tenant's does", async () => {
    const [mine, other] = orgs;
    if (mine === undefined || other === undefined) throw new Error("no tenant");
    // a read through a connector, at an address that is not a known service's own (ADR-037 §4)
    await setup(sql`insert into verification_results
      select (jsonb_populate_record(null::verification_results, to_jsonb(r)
              || jsonb_build_object('id', gen_random_uuid(), 'check', 'connector_read'))).*
        from verification_results r where action_id = ${mine.id}::uuid`);
    for (const o of [mine, other])
      await withOrg(pgx.app, o.t.org, (tx) =>
        setReceiptPublication(tx, { actionId: o.id, userId: o.t.user, public: true }),
      );
    const days = (o: typeof mine, audience: "private" | "public") =>
      withOrgSnapshot(pgx.app, o.t.org, async (tx) => {
        const c = await readActionPack(tx, o.t.org, { kind: "action", receiptId: o.id, audience }, SETTINGS, null); // prettier-ignore
        return [c?.signaturesWithheld, c?.anchors.length];
      });
    expect(await days(mine, "public")).toEqual([true, 0]);
    expect(await days(mine, "private")).toEqual([false, 2]);
    expect(await days(other, "public")).toEqual([false, 1]);
  });
});
