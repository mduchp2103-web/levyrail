// REAL POSTGRES: the worker's typed calls of the two signing queues of ADR-034, and the pack route's
// two reads. Two agencies with a client org each. Refusals come back as their class, a database error
// without a parameter, and an org reads and requests its own packs only.
import { createHash, randomUUID } from "node:crypto";
import { inspect } from "node:util";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type EvidencePackAudience,
  type EvidencePackSignJob,
  ReceiptSignRefused,
  ReceiptSignerDbError,
  claimConfirmationSignJobs,
  claimEvidencePackSignJobs,
  confirmReceiptAsAgency,
  confirmationSignInput,
  endConfirmationSignJob,
  endEvidencePackSignJob,
  evidencePackSignInput,
  latestEvidencePack,
  listConfirmations,
  recordConfirmationSignature,
  recordEvidencePack,
  releaseConfirmationSignJob,
  releaseEvidencePackSignJob,
  requestEvidencePack,
  storedConfirmationSignatures,
  withOrg,
} from "../src/index.js";
import { type Client, confirmationWorld } from "./confirmation-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

const ISS = "https://levyrail.test";
const sha = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");
const signature = new Uint8Array(64).fill(0x22);

describePg("the signing calls of confirmations and evidence packs (real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: Awaited<ReturnType<typeof confirmationWorld>>;
  beforeAll(async () => {
    pgx = await freshPostgres();
    w = await confirmationWorld(pgx, "Sc");
  });
  afterAll(async () => {
    await pgx.close();
  });

  const jcs = async (p: unknown) =>
    Buffer.from(
      (
        await queryRows<{ t: string }>(
          pgx.admin,
          sql`select receipt_jcs(${JSON.stringify(p)}::jsonb) as t`,
        )
      )[0]?.t ?? "",
    );
  const packJob = async (receipt: string, audience: EvidencePackAudience) => {
    const found = (await claimEvidencePackSignJobs(pgx.worker, 100, 60)).find(
      (j) => j.receiptId === receipt && j.audience === audience,
    );
    if (found === undefined) throw new Error("no job was claimed");
    return found;
  };
  const list = async (j: EvidencePackSignJob, pdf: string) => {
    const file = (path: string, meaning: string, body: string) => ({
      path,
      meaning,
      size: String(body.length),
      sha256: sha(body),
    });
    return {
      manifest: await jcs({
        schema: "levyrail.evidence_pack_manifest.v1",
        receipt_kind: j.kind,
        receipt_id: j.receiptId,
        audience: j.audience,
        files: [
          file("README.txt", "readme", "r"),
          file("receipt.json", "receipt", "{}"),
          file("receipt.jws", "receipt_signature", "j"),
          file("summary.pdf", "summary", pdf),
        ],
      }),
      summaryPdf: Buffer.from(pdf),
    };
  };
  const refused = async (p: Promise<unknown>, refusal: string) => {
    const e = await p.then(
      () => null,
      (x: unknown) => x,
    );
    expect(e).toBeInstanceOf(ReceiptSignRefused);
    expect(e).toMatchObject({ refusal });
  };
  const gone = async (p: Promise<unknown>, code: string, secret: string) => {
    const e = await p.then(
      () => null,
      (x: unknown) => x,
    );
    expect(e).toBeInstanceOf(ReceiptSignerDbError);
    expect(e).toMatchObject({ code });
    // the whole chain of causes, as a log of the object would print it
    expect(inspect(e, { depth: 10, showHidden: true })).not.toContain(secret);
  };

  it("a pack's list goes from claim to the route's read, and only its own org reads it", async () => {
    const [A, B] = await w.clients();
    for (const [t, other, kind] of [
      [A, B, "action"],
      [B, A, "verification"],
    ] as const) {
      const receiptId = kind === "action" ? await w.action(t) : await w.verification(t);
      const latest = (c: Client, audience: EvidencePackAudience = "private") =>
        withOrg(pgx.app, c.org, (tx) => latestEvidencePack(tx, { kind, receiptId, audience }));
      expect(await withOrg(pgx.app, other.org, (tx) => requestEvidencePack(tx, kind, receiptId))).toBe(false); // prettier-ignore
      expect(await withOrg(pgx.app, t.org, (tx) => requestEvidencePack(tx, kind, receiptId))).toBe(true); // prettier-ignore
      const j = await packJob(receiptId, "private");
      expect(j).toMatchObject({ orgId: t.org, kind, claims: 1 });
      const l = await list(j, "%PDF");
      const payload = await jcs({ ...(await evidencePackSignInput(pgx.worker, j, l)), iss: ISS });
      const s = { payload, kid: w.kid, signature };
      const gapped = { ...s, payload: Buffer.from(`${payload.toString()} `) };
      await refused(recordEvidencePack(pgx.worker, j, l, gapped), "receipt_content_changed");
      await refused(
        recordEvidencePack(pgx.worker, j, l, { ...s, kid: "lr-202612-00000000" }),
        "receipt_key_unusable",
      );
      await gone(evidencePackSignInput(pgx.worker, j, { ...l, summaryPdf: null }), "23514", j.claimToken); // prettier-ignore
      await gone(endEvidencePackSignJob(pgx.worker, j), "23514", j.claimToken);
      expect(await latest(t)).toBeNull();
      expect(await recordEvidencePack(pgx.worker, j, l, s)).toBe(true);
      await gone(recordEvidencePack(pgx.worker, j, l, s), "55P03", j.claimToken);
      expect(await releaseEvidencePackSignJob(pgx.worker, j, 60)).toBe(false);
      expect(await endEvidencePackSignJob(pgx.worker, j)).toBe(false);
      const got = await latest(t);
      expect(got).toMatchObject({ kid: w.kid });
      expect(got === null ? null : [got.manifest, got.summaryPdf, got.payload].map((b) => sha(b ?? ""))) // prettier-ignore
        .toEqual([sha(l.manifest), sha("%PDF"), sha(payload)]);
      expect(got?.jws.split(".").map((x) => Buffer.from(x, "base64url").toString("latin1"))).toEqual([
        `{"alg":"EdDSA","kid":"${w.kid}","typ":"levyrail-pack+jws"}`,
        payload.toString("latin1"),
        Buffer.from(signature).toString("latin1"),
      ]); // prettier-ignore
      // stored and nothing changed since; then a change waits, in the same read as the list
      expect((await latest(t))?.pending).toBe(false);
      await w.raw(sql`select queue_evidence_packs(${t.org}::uuid, ${kind === "action" ? receiptId : null}::uuid, ${kind === "action" ? null : receiptId}::uuid)`); // prettier-ignore
      expect((await latest(t))?.pending).toBe(true);
      // the newer list is the one that is read
      const j2 = await packJob(receiptId, "private");
      const l2 = await list(j2, "%PDF-2");
      const payload2 = await jcs({ ...(await evidencePackSignInput(pgx.worker, j2, l2)), iss: ISS }); // prettier-ignore
      expect(await recordEvidencePack(pgx.worker, j2, l2, { ...s, payload: payload2 })).toBe(true);
      const newer = await latest(t);
      expect([newer?.manifest, newer?.summaryPdf].map((b) => sha(b ?? ""))).toEqual([sha(l2.manifest), sha("%PDF-2")]); // prettier-ignore
      expect(await latest(t, "private_withheld")).toBeNull();
      expect(await latest(other)).toBeNull();
      expect(await withOrg(pgx.app, t.agency, (tx) => latestEvidencePack(tx, { kind, receiptId, audience: "private" }))).toBeNull(); // prettier-ignore
    }
  });

  it("a confirmation goes from claim to its listed signature, in its own org", async () => {
    const [A, B] = await w.clients();
    const receiptId = await w.verification(A);
    const user = await w.agent(A);
    const made = await withOrg(
      pgx.app,
      A.org,
      (tx) =>
      confirmReceiptAsAgency(tx, { userId: user, kind: "verification", receiptId, withdraws: null }), // prettier-ignore
    );
    if (made.outcome !== "recorded") throw new Error(made.outcome);
    const j = (await claimConfirmationSignJobs(pgx.worker, 100, 60)).find(
      (x) => x.confirmationId === made.confirmationId,
    );
    if (j === undefined) throw new Error("no job was claimed");
    expect(j.orgId).toBe(A.org);
    const payload = await jcs({ ...(await confirmationSignInput(pgx.worker, j)), iss: ISS });
    const s = { payload, kid: w.kid, signature };
    const stored = (c: Client) =>
      withOrg(pgx.worker, c.org, (tx) => storedConfirmationSignatures(tx, made.confirmationId));
    await gone(endConfirmationSignJob(pgx.worker, j), "23514", j.claimToken);
    await gone(
      confirmationSignInput(pgx.worker, { ...j, claimToken: randomUUID() }),
      "55P03",
      j.claimToken,
    );
    expect(await stored(A)).toEqual([]);
    await recordConfirmationSignature(pgx.worker, j, s);
    expect((await stored(A)).map((x) => [x.kid, sha(x.payload)])).toEqual([[w.kid, sha(payload)]]);
    expect(await stored(B)).toEqual([]);
    expect(await releaseConfirmationSignJob(pgx.worker, j, 60)).toBe(false);
    expect(await endConfirmationSignJob(pgx.worker, j)).toBe(false);
    const [row] = await withOrg(pgx.app, A.org, (tx) =>
      listConfirmations(tx, { kind: "verification", receiptId }),
    );
    expect(row?.signatures).toHaveLength(1);
  });

  const confirmed = async (t: Client) => {
    const receiptId = await w.verification(t);
    const userId = await w.agent(t);
    const r = await withOrg(pgx.app, t.org, (tx) =>
      confirmReceiptAsAgency(tx, { userId, kind: "verification", receiptId, withdraws: null }),
    );
    if (r.outcome !== "recorded") throw new Error(r.outcome);
    return r.confirmationId;
  };
  /** Seconds from the database's now, which one transaction may make a little old. */
  const near = (at: Date | undefined, seconds: number) => {
    expect(Math.abs((at?.getTime() ?? 0) - Date.now() - seconds * 1000)).toBeLessThan(30_000);
  };
  const runAfter = async (jobs: "confirmation_sign_jobs" | "evidence_pack_sign_jobs", id: string) =>
    (
      await queryRows<{ status: string; at: string }>(
        pgx.admin,
        sql`select status, run_after::text as at from ${sql.identifier(jobs)} where id = ${id}::uuid`,
      )
    )[0];

  it("a claim takes the count and the lease asked for; a live one is given back until the time asked for", async () => {
    const [A, B] = await w.clients();
    await w.raw(sql`delete from evidence_pack_sign_jobs`);
    await w.raw(sql`delete from confirmation_sign_jobs`);
    for (const t of [A, B]) {
      await confirmed(t);
      const receiptId = await w.action(t);
      await withOrg(pgx.app, t.org, (tx) => requestEvidencePack(tx, "action", receiptId));
    }
    const c = await claimConfirmationSignJobs(pgx.worker, 1, 600);
    const p = await claimEvidencePackSignJobs(pgx.worker, 1, 600);
    expect([c.length, p.length]).toEqual([1, 1]);
    for (const j of [c[0], p[0]]) near(j?.leaseUntil, 600);
    const [cj, pj] = [c[0], p[0]];
    if (cj === undefined || pj === undefined) throw new Error("no job was claimed");
    expect(await releaseConfirmationSignJob(pgx.worker, cj, 1200)).toBe(true);
    expect(await releaseEvidencePackSignJob(pgx.worker, pj, 1200)).toBe(true);
    for (const row of [
      await runAfter("confirmation_sign_jobs", cj.jobId),
      await runAfter("evidence_pack_sign_jobs", pj.jobId),
    ]) {
      expect(row?.status).toBe("queued");
      near(new Date(row?.at ?? ""), 1200);
    }
    // given back: the claim is gone
    expect(await releaseConfirmationSignJob(pgx.worker, cj, 1200)).toBe(false);
    expect(await releaseEvidencePackSignJob(pgx.worker, pj, 1200)).toBe(false);
  });

  it("the read after a lost answer is of that confirmation only; one signed by the same key is refused as signed", async () => {
    const [A, B] = await w.clients();
    await w.raw(sql`delete from confirmation_sign_jobs`);
    const [one, two, other] = [await confirmed(A), await confirmed(A), await confirmed(B)];
    const jobs = await claimConfirmationSignJobs(pgx.worker, 100, 60);
    const job = (id: string) => {
      const j = jobs.find((x) => x.confirmationId === id);
      if (j === undefined) throw new Error("no job was claimed");
      return j;
    };
    const sign = async (id: string) => {
      const payload = await jcs({ ...(await confirmationSignInput(pgx.worker, job(id))), iss: ISS }); // prettier-ignore
      return { payload, kid: w.kid, signature };
    };
    const stored = async (c: Client, id: string) =>
      (await withOrg(pgx.worker, c.org, (tx) => storedConfirmationSignatures(tx, id))).map((x) => sha(x.payload)); // prettier-ignore
    const [first, foreign] = [await sign(one), await sign(other)];
    await recordConfirmationSignature(pgx.worker, job(one), first);
    await recordConfirmationSignature(pgx.worker, job(other), foreign);
    expect([await stored(A, one), await stored(A, two)]).toEqual([[sha(first.payload)], []]);
    expect([await stored(B, other), await stored(B, one)]).toEqual([[sha(foreign.payload)], []]);
    // a signature of this key is there already, while the job is still claimed
    const again = await sign(two);
    await w.raw(sql`insert into confirmation_signatures (id, org_id, confirmation_id, kid, payload, payload_sha256, signature)
      values (gen_random_uuid(), ${A.org}::uuid, ${two}::uuid, ${w.kid}, ${again.payload}, ${createHash("sha256").update(again.payload).digest()}, ${Buffer.from(signature)})`);
    await refused(recordConfirmationSignature(pgx.worker, job(two), again), "receipt_already_signed"); // prettier-ignore
    expect(await endConfirmationSignJob(pgx.worker, job(two))).toBe(true);
    expect(await endConfirmationSignJob(pgx.worker, job(two))).toBe(false);
  });

  it("an erased org's jobs come back as that refusal, and end", async () => {
    const [A] = await w.clients();
    const receiptId = await w.action(A);
    await withOrg(pgx.app, A.org, (tx) => requestEvidencePack(tx, "action", receiptId));
    const j = await packJob(receiptId, "private");
    const l = await list(j, "%PDF");
    await w.markErased(A.org);
    await refused(evidencePackSignInput(pgx.worker, j, l), "receipt_org_erased");
    expect(await endEvidencePackSignJob(pgx.worker, j)).toBe(true);
  });
});
