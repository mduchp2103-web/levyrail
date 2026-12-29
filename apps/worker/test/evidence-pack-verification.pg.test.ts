// REAL POSTGRES: the pack of a verification's receipt (ADR-032, ADR-034 §4.2), from its rows to the signed
// list, in two tenants. The signature is the one the worker's own job makes, the job is the one the
// database queued with it, and `receipt.json` is held to the bytes of the route's answer.
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import {
  anchorBatchInput,
  type EvidencePackSignJob,
  claimEvidencePackSignJobs,
  claimVerificationJobs,
  claimVerificationSignJobs,
  createApiKey,
  latestEvidencePack,
  recordAnchorBatch,
  recordVerificationRead,
  withOrgSnapshot,
} from "@levyrail/db";
import { packFiles, servePack } from "@levyrail/evidence-pack";
import { readVerificationPack } from "@levyrail/pack-reader";
import {
  type JsonValue,
  canonicalBytes,
  verifyAnchorProof,
  verifyEvidencePack,
} from "@levyrail/sdk";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createApp } from "../../api/src/index.js";
import { PEPPER, call } from "../../api/test/actions-harness.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { type Org, verificationWorld } from "../../../packages/db/test/verification-fixtures.js";
import { readPdf } from "../../../packages/pack-summary/test/read-pdf.js";
import { buildAnchorTree } from "../src/anchor-tree.js";
import { packBuilder } from "../src/evidence-pack-builder.js";
import { runEvidencePackSign } from "../src/evidence-pack-sign-job.js";
import { SigningGate, readSigningConfig } from "../src/receipt-signing.js";
import { runVerificationSign } from "../src/verification-sign-job.js";

const ISS = "https://api.pack-verification.example";
const SETTINGS = { issuer: ISS, currency: "USD" };
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const raw = Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url");
const kid = `lr-202612-${createHash("sha256").update(raw).digest("hex").slice(0, 8)}`;
const jwks = { issuer: ISS, keys: [{ kty: "OKP", crv: "Ed25519", alg: "EdDSA", kid, x: raw.toString("base64url"), status: "active" }] }; // prettier-ignore
const now = () => new Date();
const T1 = new Date("2026-12-24T12:00:03.120Z");
const T2 = new Date("2026-12-24T12:05:03.120Z");

describePg("the evidence pack of a verification (real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: ReturnType<typeof verificationWorld>;
  let signing: { gate: SigningGate; log: (l: string) => void };
  let app: ReturnType<typeof createApp>;
  let orgs: [Org, Org];
  const builder = packBuilder({ ...SETTINGS, appOrigin: "https://app.pack-verification.example" });
  beforeAll(async () => {
    pgx = await freshPostgres();
    w = verificationWorld(pgx, "Pv");
    await pgx.adminPool.query("select add_receipt_signing_key($1, $2, $3)", [kid, raw, ISS]);
    const config = readSigningConfig(
      {
        LEVYRAIL_RECEIPT_SIGNING_KEY: privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"), // prettier-ignore
        LEVYRAIL_RECEIPT_SIGNING_KID: kid,
        LEVYRAIL_RECEIPT_ISSUER: ISS,
      },
      "production",
    );
    const gate = new SigningGate(config, () => undefined);
    expect(await gate.refresh(pgx.worker, now())).toBe(true);
    signing = { gate, log: () => undefined };
    app = createApp({ db: pgx.app, apiKey: { pepper: PEPPER }, receiptIssuer: ISS });
    orgs = await w.pair();
  });
  afterAll(async () => {
    await pgx.close();
  });
  const setup = (q: ReturnType<typeof sql>) =>
    pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(q);
    });
  /** One read of verification `id`, as the worker stores it. */
  const readOnce = async (id: string, result: "pass" | "unknown", at: Date) => {
    await setup(sql`update verification_jobs set run_after = now() where verification_id = ${id}::uuid and status = 'queued'`); // prettier-ignore
    const job = (await claimVerificationJobs(pgx.worker, 100, 60)).find((j) => j.verificationId === id); // prettier-ignore
    if (job === undefined) throw new Error("no read job was claimed");
    const pass = result === "pass";
    const code = pass ? null : "pending";
    return recordVerificationRead(pgx.worker, job, {
      checks: [{ check: "page_found", result, code, evidence: { title_sha256: "ab" }, checkedAt: at }], // prettier-ignore
      verdict: pass ? "VERIFIED" : "PENDING",
      code,
      failed: null,
      matchedBy: pass ? "reported" : null,
      objectKey: pass ? "obj-1" : null,
    });
  };
  const sign = async (id: string) => {
    const job = (await claimVerificationSignJobs(pgx.worker, 100, 60)).find((j) => j.verificationId === id); // prettier-ignore
    if (job === undefined) throw new Error("no signing job was claimed");
    expect(await runVerificationSign(pgx.worker, signing, job, now)).toBe("signed");
  };
  const decided = async (t: Org) => {
    const { id } = await w.create(t);
    expect((await readOnce(id, "pass", T1)).outcome).toBe("done");
    await sign(id);
    return id;
  };
  /**
   * The route's answer less the owner's publication state (`public`, `public_id`, ADR-032 §3.6a),
   * which a signed pack never holds: removed by name, so any other new field still differs.
   */
  const answerOf = async (t: Org, id: string): Promise<JsonValue> => {
    const { key } = await createApiKey(pgx.admin, t.org, ["actions:read"], { pepper: PEPPER, agentId: t.agent }); // prettier-ignore
    const answer = (await (await call(app, "GET", `/v1/verifications/${id}`, key)).json()) as Record<string, JsonValue>; // prettier-ignore
    const { public: shown, public_id: publicId, ...rest } = answer;
    expect([typeof shown, publicId === null || typeof publicId === "string"]).toEqual(["boolean", true]); // prettier-ignore
    return rest;
  };
  const readAs = (
    t: Org,
    id: string,
    audience: "private" | "private_withheld" | "public" = "private",
    agentId: string | null = null,
    db = pgx.app,
  ) =>
    withOrgSnapshot(db, t.org, (tx) =>
      readVerificationPack(
        tx,
        { kind: "verification", receiptId: id, audience },
        { agentId },
        SETTINGS,
        kid,
      ),
    );
  /** Signs the packs the database queued for `id`, then serves one as the API does. */
  const packOf = async (t: Org, id: string) => {
    const jobs = (await claimEvidencePackSignJobs(pgx.worker, 100, 60)).filter((j) => j.receiptId === id); // prettier-ignore
    expect(jobs.map((j) => [j.kind, j.audience]).sort()).toEqual([["verification", "private"], ["verification", "private_withheld"]]); // prettier-ignore
    for (const j of jobs)
      expect(await runEvidencePackSign(pgx.worker, signing, j, now, builder)).toBe("signed");
    const of = { kind: "verification", receiptId: id, audience: "private" } as const;
    const { zip, current, pdf } = await withOrgSnapshot(pgx.app, t.org, async (tx) => {
      const stored = await latestEvidencePack(tx, of);
      const content = await readVerificationPack(
        tx,
        of,
        { agentId: null },
        SETTINGS,
        stored?.kid ?? null,
      );
      if (content === null || stored?.summaryPdf == null) throw new Error("no stored pack");
      return { ...servePack(of, content, stored), pdf: Buffer.from(stored.summaryPdf) };
    });
    expect(current).toBe(true);
    const opts = { expectedKind: "verification", expectedReceiptId: id, expectedIssuer: ISS } as const; // prettier-ignore
    expect((await verifyEvidencePack(zip, jwks, opts)).result).toBe("valid");
    return { all: readPdf(pdf).pages.flat() };
  };

  it("signs the pack of a verified one; receipt.json is the route's own answer, and no other tenant has it", async () => {
    for (const [t, other] of [
      [orgs[0], orgs[1]],
      [orgs[1], orgs[0]],
    ] as const) {
      const id = await decided(t);
      const { all } = await packOf(t, id);
      const answer = await answerOf(t, id);
      const c = await readAs(t, id);
      if (c === null) throw new Error("no pack");
      const files = packFiles(
        { kind: "verification", receiptId: id, audience: "private" },
        c,
        true,
      );
      expect(Buffer.from(files.find((f) => f.path === "receipt.json")?.data ?? [])).toEqual(Buffer.from(canonicalBytes(answer))); // prettier-ignore
      expect(Object.keys(c.receipt as Record<string, unknown>)).not.toEqual(expect.arrayContaining(["public"])); // prettier-ignore
      expect(Object.keys(c.receipt as Record<string, unknown>)).not.toEqual(expect.arrayContaining(["public_id"])); // prettier-ignore
      expect(all.slice(1, 3)).toEqual(["Verification", "VERIFIED"]);
      expect(all.join(" ").replace(/ +/g, " ")).toContain(`Signed by Levyrail · key ${kid} Receipt`); // prettier-ignore
      expect(all).toContain("evidence/page_found.json");
      expect(all.join("\n")).not.toContain("Launch notes");
      expect(await readAs(other, id)).toBeNull();
      expect(await readAs(t, id, "public")).toBeNull();
      // an agent's key finds its own agent's only (ADR-032 §3.2)
      expect(await readAs(t, id, "private", t.agent)).toEqual(await readAs(t, id));
      expect(await readAs(t, id, "private", randomUUID())).toBeNull();
      // the newest of its own times: here the signature's, after the verdict
      expect(c.stateAsOf > (answer as { decided_at: string }).decided_at).toBe(true);
    }
  });

  it("is the route's own answer in every state and for every verdict, the same for both readers", async () => {
    for (const t of orgs) {
      const check = async (id: string, said: object) => {
        const [mine, answer] = [await readAs(t, id), await answerOf(t, id)];
        expect(answer).toMatchObject(said);
        expect(mine?.receipt).toEqual(answer);
        expect(await readAs(t, id, "private", null, pgx.worker)).toEqual(mine);
        // no read of the object is stored yet, so there is nothing that the withheld pack leaves out
        expect(await readAs(t, id, "private_withheld")).toEqual(mine);
      };
      const { id: reading } = await w.create(t);
      await check(reading, { state: "reading", verdict: null });
      for (const [verdict, result, code] of [
        ["VERIFIED", "pass", null],
        ["MISMATCH", "fail", "title"],
        ["UNVERIFIABLE", "unknown", "timeout"],
      ] as const) {
        const { id } = await w.create(t);
        const job = (await claimVerificationJobs(pgx.worker, 100, 60)).find((j) => j.verificationId === id); // prettier-ignore
        if (job === undefined) throw new Error("no read job was claimed");
        await recordVerificationRead(pgx.worker, job, { checks: [{ check: "page_found", result, code, evidence: { title_sha256: "ab" }, checkedAt: T1 }], verdict, code, failed: verdict === "MISMATCH" ? "title" : null, matchedBy: verdict === "VERIFIED" ? "reported" : null, objectKey: verdict === "UNVERIFIABLE" ? null : "obj-1" }); // prettier-ignore
        await check(id, { state: "done", verdict, signature: "pending" });
        await sign(id);
        await check(id, { state: "done", verdict, signature: { kid } });
      }
    }
  });

  it("a job of one that reads again, or of an erased org, ends and stores no list", async () => {
    for (const t of orgs) {
      const run = (j: EvidencePackSignJob) => runEvidencePackSign(pgx.worker, signing, j, now, builder); // prettier-ignore
      const jobOf = async (id: string) => {
        const j = (await claimEvidencePackSignJobs(pgx.worker, 100, 60)).find((x) => x.receiptId === id && x.audience === "private"); // prettier-ignore
        if (j === undefined) throw new Error("no pack job was claimed");
        return j;
      };
      const count = async (id: string) =>
        (await pgx.adminPool.query<{ n: string }>("select count(*) as n from evidence_packs where verification_id = $1", [id])).rows[0]?.n; // prettier-ignore
      const x = await decided(t);
      const again = await jobOf(x);
      await setup(sql`update verifications set state = 'reading', verdict = null, decided_at = null, matched_by = null where id = ${x}::uuid`); // prettier-ignore
      expect([await run(again), await count(x)]).toEqual(["ended_void", "0"]);
      const y = await decided(t);
      const gone = await jobOf(y);
      await setup(sql`insert into org_content_erasures (org_id, erased_at, erasure_request_id) values (${t.org}::uuid, now(), gen_random_uuid())`); // prettier-ignore
      try {
        expect([await run(gone), await count(y)]).toEqual(["ended_void", "0"]);
      } finally {
        await setup(sql`delete from org_content_erasures where org_id = ${t.org}::uuid`);
      }
    }
  });

  it("a full verification that read twice keeps both reads; while it reads there is no verdict and no signature", async () => {
    const t = orgs[0];
    const { id } = await w.create(t, { tier: "full" });
    const first = await readAs(t, id);
    expect(first?.receipt).toEqual(await answerOf(t, id));
    expect([first?.evidence, first?.signatures]).toEqual([[], []]);
    expect((await readOnce(id, "unknown", T1)).outcome).toBe("reread");
    expect((await readAs(t, id))?.evidence).toHaveLength(1);
    // while it reads, the state is that of its last read
    const { id: still } = await w.create(t, { tier: "full" });
    const at = new Date(Date.now() + 1_000);
    expect((await readOnce(still, "unknown", at)).outcome).toBe("reread");
    expect((await readAs(t, still))?.stateAsOf).toBe(at.toISOString());
    expect((await readOnce(id, "pass", T2)).outcome).toBe("done");
    expect((await readAs(t, id))?.receipt).toEqual(await answerOf(t, id));
    await sign(id);
    const { all } = await packOf(t, id);
    const checks = all.slice(all.indexOf("Checked at") + 1, all.indexOf("Confirmations"));
    expect(checks).toEqual(["page_found", "unknown", "24 Dec 2026, 12:00 UTC", "page_found", "pass", "24 Dec 2026, 12:05 UTC"]); // prettier-ignore
    expect((await readAs(t, id))?.evidence).toMatchObject([{ check: "page_found", value: [{ code: "pending" }, { code: null }] }]); // prettier-ignore
  });

  it("says that the org was erased, and of that org only", async () => {
    const [a, b] = orgs;
    const [x, y] = [await decided(a), await decided(b)];
    await setup(sql`insert into org_content_erasures (org_id, erased_at, erasure_request_id) values (${a.org}::uuid, now(), gen_random_uuid())`); // prettier-ignore
    expect([(await readAs(a, x))?.orgErased, (await readAs(b, y))?.orgErased]).toEqual([true, false]); // prettier-ignore
    expect((await readAs(a, x, "private", null, pgx.worker))?.orgErased).toBe(true);
    expect((await readAs(b, y, "private", null, pgx.worker))?.orgErased).toBe(false);
    await setup(sql`delete from org_content_erasures where org_id = ${a.org}::uuid`);
    expect((await readAs(a, x))?.orgErased).toBe(false);
  });

  it("a confirmation of it is of its one version", async () => {
    const t = orgs[1];
    const id = await decided(t);
    await setup(sql`insert into receipt_confirmations (id, org_id, verification_id, receipt_version, receipt_payload_sha256,
        party, user_id, confirmed_at)
      values (${randomUUID()}::uuid, ${t.org}::uuid, ${id}::uuid, 1, sha256('x'), 'agency', ${t.user}::uuid, '2099-01-02T10:00:00Z')`);
    const text = (await packOf(t, id)).all.join(" ").replace(/ +/g, " ");
    expect(text).toContain("Confirmed by the agency, 2 Jan 2099, 10:00 UTC · version 1 · not signed yet."); // prettier-ignore
  });

  it("a read that did not pass shows the judge's words, never what the source holds; one that passed, all of it", async () => {
    for (const t of orgs) {
      const evidence = { fetched_at: "2026-12-24T12:00:03.120Z", provider: "notion", verdict: "mismatch", object_id: "re_1", object_status: "succeeded", amount_minor: "987654", currency: "EUR", created_at: null, failed: "amount", matched_by: "reported", error: null }; // prettier-ignore
      const { id } = await w.create(t);
      const job = (await claimVerificationJobs(pgx.worker, 100, 60)).find((j) => j.verificationId === id); // prettier-ignore
      if (job === undefined) throw new Error("no read job was claimed");
      await recordVerificationRead(pgx.worker, job, { checks: [{ check: "connector_read", result: "fail", code: "amount", evidence, checkedAt: T1 }], verdict: "MISMATCH", code: "amount", failed: "amount", matchedBy: null, objectKey: "re_1" }); // prettier-ignore
      const shown = { fetched_at: evidence.fetched_at, provider: "notion", verdict: "mismatch", failed: "amount", matched_by: "reported", error: null }; // prettier-ignore
      const withheld = ["amount_minor", "created_at", "currency", "object_id", "object_status"];
      const read = await readAs(t, id);
      expect(read?.evidence).toEqual([{ check: "connector_read", value: { check: "connector_read", result: "fail", code: "amount", checked_at: T1.toISOString(), evidence: shown, withheld } }]); // prettier-ignore
      await sign(id);
      const { all } = await packOf(t, id);
      expect(all.slice(1, 3)).toEqual(["Verification", "MISMATCH"]);
      const passed = await readAs(t, await decided(t));
      expect(passed?.evidence).toMatchObject([{ value: { evidence: { title_sha256: "ab" }, withheld: [] } }]); // prettier-ignore
    }
  });

  it("its place in a day's tree is in the pack, by its own kind of entry (ADR-023 §4.1)", async () => {
    const ids = [await decided(orgs[0]), await decided(orgs[1])] as const;
    await setup(sql`update verification_signatures set signed_at = date_trunc('day', now(), 'UTC') - interval '1 hour'`); // prettier-ignore
    const claim = { jobId: randomUUID(), claimToken: randomUUID() };
    await setup(sql`insert into receipt_anchor_jobs (id, kind, status, run_after, lease_until, claim_token, claims)
      values (${claim.jobId}::uuid, 'anchor_build', 'claimed', now(), now() + interval '10 minutes', ${claim.claimToken}::uuid, 1)`);
    const input = await anchorBatchInput(pgx.worker, claim);
    if (input === null) throw new Error("nothing to anchor");
    await recordAnchorBatch(pgx.worker, claim, { cutAt: input.cutAt, chains: ["eip155:8453"], ...buildAnchorTree(input.rows) }); // prettier-ignore
    for (const [i, id] of ids.entries()) {
      const c = await readAs(orgs[i] as Org, id);
      expect(c?.anchors).toHaveLength(1);
      expect(c?.anchors[0]?.entries).toHaveLength(1);
      const [entry] = c?.anchors[0]?.entries ?? [];
      const [jws = ""] = c?.signatures ?? [];
      expect((await verifyAnchorProof(jws, entry, { kind: "verification" })).result).toBe("included"); // prettier-ignore
      expect((await verifyAnchorProof(jws, entry)).result).toBe("malformed");
    }
  });
});
