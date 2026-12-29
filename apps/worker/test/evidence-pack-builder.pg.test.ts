// REAL POSTGRES: the worker's pack of an action receipt, from its rows to the signed list and the PDF
// (ADR-034 §4.2, §4.3; docs/design/pdf/summary-pdf.md), in two tenants. What the PDF says is read back
// from its bytes; the API, on its own connection, serves the same pack from the same rows.
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import {
  type EvidencePackAudience,
  type EvidencePackSignJob,
  claimEvidencePackSignJobs,
  latestEvidencePack,
  publishedReceiptId,
  setReceiptPublication,
  withOrg,
  withOrgSnapshot,
} from "@levyrail/db";
import { servePack } from "@levyrail/evidence-pack";
import { readActionPack } from "@levyrail/pack-reader";
import { verifyEvidencePack } from "@levyrail/sdk";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createApp } from "../../api/src/index.js";
import { PEPPER } from "../../api/test/actions-harness.js";
import { verifiedAction } from "../../api/test/verified-action.js";
import { type DelegatedTenant, delegatedTenant } from "../../../packages/db/test/delegated-fixtures.js"; // prettier-ignore
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "../../../packages/db/test/pg.js"; // prettier-ignore
import { readPdf } from "../../../packages/pack-summary/test/read-pdf.js";
import { packBuilder } from "../src/evidence-pack-builder.js";
import { NoPackError, runEvidencePackSign } from "../src/evidence-pack-sign-job.js";
import { SigningGate, readSigningConfig } from "../src/receipt-signing.js";

const ISS = "https://api.pack-builder.example";
const SETTINGS = { issuer: ISS, currency: "USD" };
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const raw = Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url");
const kid = `lr-202612-${createHash("sha256").update(raw).digest("hex").slice(0, 8)}`;
const jwks = { issuer: ISS, keys: [{ kty: "OKP", crv: "Ed25519", alg: "EdDSA", kid, x: raw.toString("base64url"), status: "active" }] }; // prettier-ignore
const now = () => new Date();

describePg("the evidence pack of an action receipt (real Postgres)", () => {
  let pgx: FreshPostgres;
  let signing: { gate: SigningGate; log: (l: string) => void };
  const lines: string[] = [];
  const orgs: { t: DelegatedTenant; id: string }[] = [];
  const builder = packBuilder({ ...SETTINGS, appOrigin: "https://app.pack-builder.example" });
  const setup = (q: ReturnType<typeof sql>) =>
    pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(q);
    });
  const signer = async () => {
    const config = readSigningConfig(
      {
        LEVYRAIL_RECEIPT_SIGNING_KEY: privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"), // prettier-ignore
        LEVYRAIL_RECEIPT_SIGNING_KID: kid,
        LEVYRAIL_RECEIPT_ISSUER: ISS,
      },
      "production",
    );
    const gate = new SigningGate(config, (l) => lines.push(l));
    expect(await gate.refresh(pgx.worker, now())).toBe(true);
    return { gate, log: (l: string) => lines.push(l) };
  };
  beforeAll(async () => {
    pgx = await freshPostgres();
    await pgx.adminPool.query("select add_receipt_signing_key($1, $2, $3)", [kid, raw, ISS]);
    signing = await signer();
    const app = createApp({ db: pgx.app, apiKey: { pepper: PEPPER }, receiptIssuer: ISS });
    for (const label of ["Pb one", "Pb two"]) {
      const t = await delegatedTenant(pgx, label, 1_000_000n);
      const id = await verifiedAction(pgx, app, t, null);
      // Setup only: version 2 over the content as it is now; this pack does not check the signature itself.
      await setup(sql`insert into receipt_signatures (id, org_id, action_id, receipt_version, kid, payload,
          payload_sha256, signature, basis_event_seq, basis_report_count, signed_at)
        select gen_random_uuid(), ${t.org}::uuid, ${id}::uuid, 2, ${kid}, p, sha256(p), decode(repeat('22', 64), 'hex'), 1, 0, now()
          from (select convert_to(receipt_jcs(receipt_payload_core(${id}::uuid) || jsonb_build_object('iss', ${ISS}::text, 'receipt_version', 2)), 'UTF8') as p) x`);
      orgs.push({ t, id });
    }
  });
  afterAll(async () => {
    await pgx.close();
  });
  const org = (i: number) => {
    const o = orgs[i];
    if (o === undefined) throw new Error("no such tenant");
    return o;
  };
  const publish = (t: DelegatedTenant, actionId: string, on: boolean) =>
    withOrg(pgx.app, t.org, (tx) =>
      setReceiptPublication(tx, { actionId, userId: t.user, public: on }),
    );
  /** Setup only: a confirmation of `version`, or the withdrawal of one, signed or not. */
  const confirm = async (
    o: { t: DelegatedTenant; id: string },
    version: number,
    more: { party?: string; withdraws?: string; changed?: boolean; signed?: boolean; at: string },
  ) => {
    // prettier-ignore
    const id = randomUUID();
    const party = more.party ?? "agency";
    const [user, request] = party === "agency" ? [o.t.user, null] : [null, randomUUID()];
    await setup(sql`insert into receipt_confirmations (id, org_id, action_id, receipt_version, receipt_payload_sha256,
        party, user_id, request_id, withdraws, address_changed_since_confirmation, confirmed_at)
      values (${id}::uuid, ${o.t.org}::uuid, ${o.id}::uuid, ${version}, sha256('x'), ${party}, ${user}::uuid,
        ${request}::uuid, ${more.withdraws ?? null}::uuid, ${more.changed ?? false}, ${more.at}::timestamptz)`);
    if (more.signed !== false)
      await setup(sql`insert into confirmation_signatures (id, org_id, confirmation_id, kid, payload, payload_sha256, signature, signed_at)
        values (gen_random_uuid(), ${o.t.org}::uuid, ${id}::uuid, ${kid}, '{}', sha256('{}'), decode(repeat('22', 64), 'hex'), ${more.at}::timestamptz)`);
    return id;
  };
  const claim = async (
    o: { t: DelegatedTenant; id: string },
    audience: EvidencePackAudience,
  ): Promise<EvidencePackSignJob> => {
    // prettier-ignore
    await setup(sql`delete from evidence_pack_sign_jobs`);
    await setup(sql`insert into evidence_pack_sign_jobs (id, org_id, action_id, audience, run_after, created_at)
                    values (gen_random_uuid(), ${o.t.org}::uuid, ${o.id}::uuid, ${audience}, now(), now())`);
    const [job] = await claimEvidencePackSignJobs(pgx.worker, 1, 60);
    if (job === undefined) throw new Error("no job was claimed");
    return job;
  };
  /** Signs the pack, then serves it as the API does; the PDF's lines, as a reader sees them. */
  const pack = async (o: { t: DelegatedTenant; id: string }, audience: EvidencePackAudience) => {
    const job = await claim(o, audience);
    expect(await runEvidencePackSign(pgx.worker, signing, job, now, builder)).toBe("signed");
    const of = { kind: "action", receiptId: o.id, audience } as const;
    const { zip, current, pdf } = await withOrgSnapshot(pgx.app, o.t.org, async (tx) => {
      const stored = await latestEvidencePack(tx, of);
      const content = await readActionPack(tx, of, SETTINGS, stored?.kid ?? null);
      if (content === null || stored?.summaryPdf == null) throw new Error("no stored pack");
      return { ...servePack(of, content, stored), pdf: Buffer.from(stored.summaryPdf) };
    });
    expect(current).toBe(true);
    const opts = { expectedKind: "action", expectedReceiptId: o.id, expectedIssuer: ISS } as const;
    expect((await verifyEvidencePack(zip, jwks, opts)).result).toBe("valid");
    return readPdf(pdf);
  };
  const between = (all: string[], from: string, to: string) =>
    all.slice(all.indexOf(from) + 1, all.indexOf(to));

  it("signs the pack from its rows; the PDF shows the receipt, and the API serves the same bytes", async () => {
    for (const o of [org(0), org(1)]) {
      const { pages, raw: bytes } = await pack(o, "private");
      const all = pages.flat();
      expect(all.slice(1, 4)).toEqual(["http.request", "VERIFIED", "Signed by Levyrail · key "]); // prettier-ignore
      expect(all[4]).toBe(`${kid} `);
      const rows = between(all, "· Version 2", "Checks");
      const row = (label: string) => rows[rows.indexOf(label) + 1];
      expect(row("Target (as approved)")).toBe("api.example.com");
      expect(row("URL")).toBe("https://api.example.com/v1/orders");
      expect(between(all, "Evidence level", "Approved").join(" ")).toBe("Verified: Levyrail read the target itself, found what was declared, and stored the evidence"); // prettier-ignore
      for (const l of ["Approved", "Executed", "Verified"]) expect(row(l)).toMatch(/^\d+ \w{3} \d{4}, \d\d:\d\d UTC$/); // prettier-ignore
      // rule 7: the hold of 0.0010 USD is not a cost, and nothing reads 0
      expect(row("Cost")).toBe("Pending");
      expect(between(all, "Checked at", "Confirmations").slice(0, 2)).toEqual(["http_check", "pass"]); // prettier-ignore
      expect(all).toContain("evidence/http_check.json");
      expect(all.join(" ")).toContain("open verifier: Levyrail's signature on the receipt and the signed list of files."); // prettier-ignore
      // no person, no other tenant, and no public address: it is not public
      const other = o === org(0) ? org(1) : org(0);
      for (const secret of ["Approver", other.id, other.t.org, "https://app."]) expect(all.join("\n")).not.toContain(secret); // prettier-ignore
      expect(bytes).not.toContain("/Figure");
    }
  });

  it("shows every confirmation by party, its version, a withdrawal and a changed address", async () => {
    const o = org(0);
    await confirm(o, 1, { at: "2099-01-01T10:00:00Z" });
    const second = await confirm(o, 2, { at: "2099-01-02T10:00:00Z" });
    await confirm(o, 2, { at: "2099-01-03T10:00:00Z", withdraws: second, signed: false });
    await confirm(o, 2, { at: "2099-01-04T10:00:00Z", party: "client", changed: true });
    const { pages } = await pack(o, "private_withheld");
    const text = between(pages.flat(), "State", "Files in this pack").join(" ").replace(/ +/g, " ");
    expect(text).toBe(
      "Agency Withdrawn by the agency, 3 Jan 2099, 10:00 UTC · version 2 · not signed yet. " +
        "Confirmed by the agency, 2 Jan 2099, 10:00 UTC · version 2. " +
        "Confirmed by the agency, 1 Jan 2099, 10:00 UTC · version 1 (an earlier version). " +
        "Client Confirmed through a link sent to the address the agency registered for the client, 4 Jan 2099, 10:00 UTC · version 2. The address was changed after the confirmation.",
    );
    expect(pages.flat().at(-1)).toContain("State as of 4 Jan 2099, 10:00 UTC");
    expect(pages.flat().join(" ")).toContain(
      "the signed confirmations and the signed list of files.",
    );
  });

  it("published: a QR to the page, the public fields only; withdrawn: the job ends, and the QR goes", async () => {
    const o = org(1);
    const { publicId } = await publish(o.t, o.id, true);
    const url = `https://app.pack-builder.example/r/${publicId ?? "?"}`;
    const pub = await pack(o, "public");
    expect(pub.raw).toContain(`/Alt (${url})`);
    const all = pub.pages.flat();
    const labels = between(all, "Receipt", "Checks");
    expect(labels).toContain("Snapshot hash");
    for (const l of ["Cost", "Evidence level", "URL", "evidence/http_check.json"]) expect(all).not.toContain(l); // prettier-ignore
    expect((await pack(o, "private")).raw).toContain(`/Alt (${url})`);

    const job = await claim(o, "public");
    await publish(o.t, o.id, false);
    expect(await runEvidencePackSign(pgx.worker, signing, job, now, builder)).toBe("ended_void");
    expect((await pack(o, "private")).raw).not.toContain("/Figure");
    expect(lines.join("\n")).not.toContain(publicId);
  });

  it("a receipt that may not be public has no QR and no public pack, whatever its publication says", async () => {
    const o = org(0);
    const { publicId } = await publish(o.t, o.id, true);
    expect(publicId).not.toBeNull();
    const address = (to: string) =>
      setup(sql`update verification_results set address_class = ${to} where action_id = ${o.id}::uuid`); // prettier-ignore
    await address("dev_allowed");
    const job = await claim(o, "private");
    const { facts } = await builder.read(pgx.worker, job, kid);
    expect(facts.publicUrl).toBeNull();
    await expect(builder.read(pgx.worker, { ...job, audience: "public" }, kid)).rejects.toThrow(NoPackError); // prettier-ignore
    await address("public");
    expect((await builder.read(pgx.worker, job, kid)).facts.publicUrl).toContain(publicId);
    // the address is a bearer link: another tenant's session does not find it (rule 2)
    const seen = (t: DelegatedTenant) => withOrg(pgx.app, t.org, (tx) => publishedReceiptId(tx, o.id)); // prettier-ignore
    expect([await seen(o.t), await seen(org(1).t)]).toEqual([publicId, null]);
  });

  it("the revoked key of the signer turns signing off and the job waits, never an endless failure", async () => {
    const o = org(1);
    const revoke = (at: string | null, why: string | null) =>
      setup(sql`update receipt_signing_keys set revoked_at = ${at}::timestamptz, revoke_reason = ${why}, untrusted_from = ${at}::timestamptz where kid = ${kid}`); // prettier-ignore
    const own = await signer(); // a gate of its own: it stays off
    await revoke("2099-01-01T00:00:00Z", "other");
    try {
      const job = await claim(o, "private");
      expect(await runEvidencePackSign(pgx.worker, own, job, now, builder)).toBe("released");
      expect(own.gate.on).toBe(false);
      expect(await queryRows(pgx.admin, sql`select status from evidence_pack_sign_jobs`)).toEqual([{ status: "queued" }]); // prettier-ignore
    } finally {
      await revoke(null, null);
    }
  });

  it("a receipt that a revoked key signed still has a signed pack: its keys and its PDF say revoked (#1401)", async () => {
    const old = Buffer.alloc(32, 0x44);
    const oldKid = `lr-202612-${createHash("sha256").update(old).digest("hex").slice(0, 8)}`;
    await pgx.adminPool.query("select add_receipt_signing_key($1, $2, $3, now() + interval '25 hours')", [oldKid, old, ISS]); // prettier-ignore
    const by = (o: { id: string }, k: string) =>
      setup(sql`update receipt_signatures set kid = ${k} where action_id = ${o.id}::uuid`);
    for (const o of [org(0), org(1)]) await by(o, oldKid);
    try {
      await pgx.adminPool.query("select revoke_receipt_signing_key($1, 'compromised')", [oldKid]);
      for (const o of [org(0), org(1)]) {
        const text = (await pack(o, "private")).pages.flat().join(" ").replace(/ +/g, " ");
        expect(text).toMatch(new RegExp(`Signed by Levyrail · key ${oldKid} · Version 2 · key revoked \\d+ \\w{3} \\d{4}, \\d\\d:\\d\\d UTC`)); // prettier-ignore
        expect(text).not.toContain("Levyrail's signature on the receipt");
        const content = await withOrgSnapshot(pgx.app, o.t.org, (tx) => readActionPack(tx, { kind: "action", receiptId: o.id, audience: "private" }, SETTINGS, kid)); // prettier-ignore
        const { keys } = content?.keys as { keys: { kid: string; status: string }[] };
        expect(keys.map((k) => [k.kid, k.status])).toEqual([[kid, "active"], [oldKid, "revoked"]]); // prettier-ignore
      }
    } finally {
      for (const o of [org(0), org(1)]) await by(o, kid);
    }
  });

  it("a content that changed after its signature is not shown as signed", async () => {
    const o = org(1);
    await setup(sql`update receipt_signatures set payload = p, payload_sha256 = sha256(p)
      from (select convert_to('{"receipt_version":2}', 'UTF8') as p) x where action_id = ${o.id}::uuid`);
    const text = (await pack(o, "private")).pages.flat().join(" ").replace(/ +/g, " ");
    expect(text).toContain(`Not signed yet: this receipt changed after Levyrail signed version 2 (key ${kid} ).`); // prettier-ignore
    expect(text).not.toContain("Signed by Levyrail");
  });

  it("a job whose receipt is not found waits an hour and is never signed", async () => {
    const o = org(0);
    const job = { ...(await claim(o, "private")), kind: "verification" as const };
    expect(await runEvidencePackSign(pgx.worker, signing, job, now, builder)).toBe("held_no_pack");
    const [j] = await queryRows<{ status: string; wait: number }>(
      pgx.admin,
      sql`select status, extract(epoch from run_after - now())::int as wait from evidence_pack_sign_jobs where id = ${job.jobId}::uuid`,
    );
    expect(j?.status).toBe("queued");
    expect(j?.wait).toBeGreaterThan(3000);
    expect(lines.at(-1)).toContain("reason=no_pack");
  });
});
