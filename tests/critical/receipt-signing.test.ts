// CRITICAL PATH: signed receipts end to end (ADR-018, ADR-018a). Real Postgres, the runtime roles
// (levyrail_worker signs, levyrail_app reads), two tenants and two sites in every case (rule 16).
// Each case goes through the public functions: the builder `receipt_sign_input` and the writer
// `record_receipt_signature` (through `receiptSignInput` / `recordReceiptSignature`), the readers
// `listReceiptSignatures` / `receipt_unsigned_reason`, and the ops function `queue_receipt_resign`.
// Keys are Ed25519 key pairs made here (node:crypto); only their public halves reach the database,
// through the owner function `add_receipt_signing_key` as the ops script adds them.
import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
  type KeyObject,
} from "node:crypto";
import {
  type CheckOutcome,
  type ClaimRef,
  ReceiptSignRefused,
  type ReceiptSignatureRow,
  cmsDrafts,
  jobs,
  listReceiptSignatures,
  listReceiptSigningKeys,
  receiptSignInput,
  receiptUnsignedReason,
  recordReceiptSignature,
  recordVerification,
  withOrg,
} from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  T0,
  action,
  authorize,
  move,
  queue,
  workflow,
} from "../../packages/db/test/action-fixtures.js";
import {
  type DelegatedTenant,
  delegatedTenant,
} from "../../packages/db/test/delegated-fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../packages/db/test/pg.js";

type K = "A" | "B" | "C" | "D";
type Key = { kid: string; raw: Buffer; priv: KeyObject; iss: string };
type Json = null | string | number | boolean | Json[] | { [k: string]: Json };
type Claim = ClaimRef & { actionId: string };

/** Case a, b and d sign for this issuer; case c has its own, so its revocation touches nothing else. */
const ISS = "https://api.critical-receipts.example";
const ISS_C = "https://api.critical-resign.example";

/** RFC 8785 for the payload's shapes (strings, integers, arrays, objects): sorted keys, no spaces. */
const jcs = (v: Json): string =>
  Array.isArray(v)
    ? `[${v.map(jcs).join(",")}]`
    : v !== null && typeof v === "object"
      ? `{${Object.keys(v)
          .sort()
          .map((k) => `${JSON.stringify(k)}:${jcs(v[k] ?? null)}`)
          .join(",")}}`
      : JSON.stringify(v);

/** A fresh Ed25519 key pair with its ADR-018a §2.1 `kid` (lr-<yyyymm>-<sha256(raw)[0..8]>). */
const newKey = (iss: string): Key => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url");
  const h = createHash("sha256").update(raw).digest("hex").slice(0, 8);
  return { kid: `lr-202612-${h}`, raw, priv: privateKey, iss };
};
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest();

describePg("signed receipts — end to end, two tenants (ADR-018, ADR-018a)", () => {
  let pg: FreshPostgres;
  const ten = {} as Record<K, DelegatedTenant>;
  const key = newKey(ISS);
  let n = 0;

  beforeAll(async () => {
    pg = await freshPostgres();
    for (const k of ["A", "B", "C", "D"] as const) {
      const t = await delegatedTenant(pg, k, 100_000_000n);
      await pg.admin.insert(cmsDrafts).values(
        Array.from({ length: 16 }, (_, i) => ({
          orgId: t.org,
          siteId: t.site,
          postId: String(500 + i),
        })),
      );
      ten[k] = t;
    }
    // The first key of an issuer is active at once (ADR-018a §2.6), as the runbook's §3 adds it.
    await addKey(key);
  });
  afterAll(async () => {
    await pg.close();
  });

  const addKey = (k: Key) =>
    pg.adminPool.query("select add_receipt_signing_key($1, $2, $3)", [k.kid, k.raw, k.iss]);

  /** A non-sandbox cms action whose execution closed SUCCEEDED (which queues its receipt_sign job). */
  const succeeded = async (k: K) => {
    const t = ten[k];
    const w = await withOrg(pg.app, t.org, (tx) => workflow(tx, t, `crs-w${String(++n)}`));
    const a = await withOrg(pg.app, t.org, (tx) => action(tx, t, w, `crs-s${String(n)}`));
    await withOrg(pg.app, t.org, (tx) => authorize(tx, t, a));
    await withOrg(pg.app, t.org, (tx) => queue(tx, t, a));
    await withOrg(pg.app, t.org, (tx) =>
      move(tx, t.org, a.id, "execution", "QUEUED", "DISPATCHING"),
    );
    await move(pg.admin, t.org, a.id, "execution", "DISPATCHING", "SUCCEEDED");
    return a.id;
  };
  /** Claims held by the test, by kind and action, until it uses them (claims of other tenants too). */
  const held = new Map<string, Claim>();
  /** Claims every due job of the kind (claim_jobs is cross-org, as the worker runs it). */
  const claimAll = async (kind: "receipt_sign" | "receipt_resign"): Promise<Claim[]> => {
    const got = (
      await queryRows<{ job_id: string; claim_token: string; action_id: string }>(
        pg.worker,
        sql`select job_id, claim_token, action_id
              from claim_jobs(1000, clock_timestamp(), 600, array[${kind}])`,
      )
    ).map((c) => ({ jobId: c.job_id, claimToken: c.claim_token, actionId: c.action_id }));
    for (const c of got) held.set(`${kind}:${c.actionId}`, c);
    return got;
  };
  /** This action's claim of the kind: one claimed now, or one claimed earlier and not used yet. */
  const claimOf = async (
    actionId: string,
    kind: "receipt_sign" | "receipt_resign" = "receipt_sign",
  ) => {
    await claimAll(kind);
    const mine = held.get(`${kind}:${actionId}`);
    if (mine === undefined) throw new Error(`no ${kind} job was claimed for the action`);
    held.delete(`${kind}:${actionId}`);
    return mine;
  };
  /** The worker's steps of ADR-018a §2.5: read the input, add iss and version, JCS, sign. */
  const signedBytes = (input: Record<string, unknown>, version: number, k: Key) => {
    const payload = Buffer.from(
      jcs({ ...(input as Record<string, Json>), iss: k.iss, receipt_version: version }),
      "utf8",
    );
    return {
      payload,
      payloadSha256: sha(payload),
      kid: k.kid,
      signature: sign(null, payload, k.priv),
      now: new Date(),
    };
  };
  const input = (k: K, c: ClaimRef) =>
    withOrg(pg.worker, ten[k].org, (tx) => receiptSignInput(tx, c));
  const record = (k: K, c: ClaimRef, s: ReturnType<typeof signedBytes>) =>
    withOrg(pg.worker, ten[k].org, (tx) => recordReceiptSignature(tx, c, s));
  /** Claim the action's job, build, sign and store at `version` with `k`; returns the stored version. */
  const signJob = async (
    t: K,
    actionId: string,
    version: number,
    k: Key,
    kind: "receipt_sign" | "receipt_resign" = "receipt_sign",
  ) => {
    const c = await claimOf(actionId, kind);
    return record(t, c, signedBytes(await input(t, c), version, k));
  };
  const list = (k: K, actionId: string) =>
    withOrg(pg.app, ten[k].org, (tx) => listReceiptSignatures(tx, actionId));
  const reason = (k: K, actionId: string, issuer = ISS) =>
    withOrg(pg.app, ten[k].org, (tx) => receiptUnsignedReason(tx, actionId, issuer));
  /** The refusal class, `accepted`, or the SQLSTATE of the first error in the cause chain. */
  const outcome = async (p: Promise<unknown>) => {
    try {
      await p;
      return "accepted";
    } catch (err) {
      if (err instanceof ReceiptSignRefused) return err.refusal;
      for (let e: unknown = err; e instanceof Error; e = e.cause) {
        const c = (e as { code?: unknown }).code;
        if (typeof c === "string") return c;
      }
      return "no-code";
    }
  };
  /** A verification conclusion through the verifier's writer: a recorded source change (§2.5). */
  const verified = async (k: K, actionId: string, result: CheckOutcome["result"]) => {
    const t = ten[k];
    const [j] = await withOrg(pg.app, t.org, (tx) =>
      tx.insert(jobs).values({ orgId: t.org, kind: "verify", actionId, runAfter: T0 }).returning(),
    );
    const [v] = (
      await queryRows<{ job_id: string; claim_token: string }>(
        pg.worker,
        sql`select job_id, claim_token from claim_jobs(1000, ${T0.toISOString()}::timestamptz, 60, array['verify'])`,
      )
    ).filter((r) => r.job_id === j?.id);
    await withOrg(pg.worker, t.org, (tx) =>
      recordVerification(
        tx,
        { jobId: v?.job_id ?? "", claimToken: v?.claim_token ?? "", orgId: t.org, actionId },
        [
          {
            check: "rest_readback",
            result,
            evidence: { status: "publish" },
            checkedAt: new Date(T0.getTime() + 1000),
          },
        ],
        new Date(T0.getTime() + 2000),
      ),
    );
  };
  /**
   * A verifier's check of one listed signature, from public data only: the public key of its `kid`
   * as the JWKS route reads it (`listReceiptSigningKeys`, issuer from the payload), Ed25519 over
   * the stored bytes, and the stored SHA-256 (read under the reader's own org) over those bytes.
   */
  const verifies = async (k: K, actionId: string, row: ReceiptSignatureRow) => {
    const body = JSON.parse(Buffer.from(row.payload).toString("utf8")) as { iss: string };
    const pub = (await listReceiptSigningKeys(pg.app, body.iss)).find((x) => x.kid === row.kid);
    if (pub === undefined) return false;
    const pk = createPublicKey({
      key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(pub.publicKey).toString("base64url") },
      format: "jwk",
    });
    const [h] = await withOrg(pg.app, ten[k].org, (tx) =>
      queryRows<{ s: Buffer }>(
        tx,
        sql`select payload_sha256 as s from receipt_signatures
             where action_id = ${actionId}::uuid and receipt_version = ${row.receiptVersion}
               and kid = ${row.kid}`,
      ),
    );
    return (
      h !== undefined &&
      Buffer.from(h.s).equals(sha(row.payload)) &&
      verify(null, row.payload, pk, row.signature)
    );
  };
  const body = (row: ReceiptSignatureRow | undefined) =>
    JSON.parse(Buffer.from(row?.payload ?? Buffer.from("{}")).toString("utf8")) as Record<
      string,
      unknown
    >;
  /** Every stored signature row of an org, as the owner sees it (the "nothing moved" snapshot). */
  const orgRows = (k: K) =>
    queryRows<{ action_id: string; receipt_version: number; kid: string; sha: string }>(
      pg.admin,
      sql`select action_id::text, receipt_version, kid, encode(payload_sha256, 'hex') as sha
            from receipt_signatures where org_id = ${ten[k].org}::uuid
           order by action_id, receipt_version, kid`,
    );

  it("a: A's signed action lists exactly one signature that verifies; B's reader sees nothing of it; B's own action is unaffected and signs on its own", async () => {
    const a = await succeeded("A");
    const b = await succeeded("B");
    expect(await reason("A", a)).toBe("not_signed_yet");
    expect(await reason("B", b)).toBe("not_signed_yet");

    expect(await signJob("A", a, 1, key)).toBe(1);

    const rowsA = await list("A", a);
    expect(rowsA.map((r) => [r.receiptVersion, r.kid])).toEqual([[1, key.kid]]);
    expect(await verifies("A", a, rowsA[0] as ReceiptSignatureRow)).toBe(true);
    const p = body(rowsA[0]);
    expect([p.action_id, p.iss, p.receipt_version, p.schema]).toEqual([
      a,
      ISS,
      1,
      "levyrail.signed_receipt.v1",
    ]);
    // No tenant id is in the signed bytes (ADR-018 §2 allowlist), of either org.
    const text = Buffer.from(rowsA[0]?.payload ?? []).toString("utf8");
    for (const k of ["A", "B"] as const) expect(text).not.toContain(ten[k].org);
    expect(await reason("A", a)).toBeNull();
    // Negative controls: the same check refuses a flipped signature byte and a flipped payload byte.
    const rowA = rowsA[0] as ReceiptSignatureRow;
    // The payload byte is one inside the action id's text, so the JSON still parses.
    const flipped = (bytes: Uint8Array, at: number) => {
      const c = Uint8Array.from(bytes);
      c[at] = (c[at] ?? 0) ^ 1;
      return c;
    };
    const inId = Buffer.from(rowA.payload).indexOf(a);
    expect(inId).toBeGreaterThan(0);
    expect(await verifies("A", a, { ...rowA, signature: flipped(rowA.signature, 0) })).toBe(false);
    expect(await verifies("A", a, { ...rowA, payload: flipped(rowA.payload, inId) })).toBe(false);

    // B's session, for A's action id: no rows, and the reason is refused as "no such action".
    expect(await list("B", a)).toEqual([]);
    expect(await outcome(reason("B", a))).toBe("P0002");
    // B's own action did not become signed by A's signature.
    expect(await list("B", b)).toEqual([]);
    expect(await reason("B", b)).toBe("not_signed_yet");

    expect(await signJob("B", b, 1, key)).toBe(1);
    const rowsB = await list("B", b);
    expect(rowsB).toHaveLength(1);
    expect(body(rowsB[0]).action_id).toBe(b);
    expect(await verifies("B", b, rowsB[0] as ReceiptSignatureRow)).toBe(true);
    expect(await reason("B", b)).toBeNull();
    // A's list is unchanged by B's signing, and A cannot read B's.
    expect((await list("A", a)).map((r) => sha(r.payload).toString("hex"))).toEqual(
      rowsA.map((r) => sha(r.payload).toString("hex")),
    );
    expect(await list("A", b)).toEqual([]);
    expect(await outcome(reason("A", b))).toBe("P0002");
  });

  it("b: content changed after signing reads not_signed_yet, a stale payload is refused, the new version signs; the old version still verifies over its own bytes", async () => {
    const id = { A: await succeeded("A"), B: await succeeded("B") };
    for (const k of ["A", "B"] as const) expect(await signJob(k, id[k], 1, key)).toBe(1);

    for (const [k, other] of [
      ["A", "B"],
      ["B", "A"],
    ] as const) {
      const before = await orgRows(other);
      const v1 = (await list(k, id[k]))[0] as ReceiptSignatureRow;
      expect(await reason(k, id[k])).toBeNull();

      // A recorded source change (a verification conclusion) moves the content.
      await verified(k, id[k], "pass");
      expect(await reason(k, id[k])).toBe("not_signed_yet");
      // The other tenant's signed action is not touched by it.
      expect(await reason(other, id[other])).toBeNull();

      const c = await claimOf(id[k]);
      // The old content at the next version is not what the action now holds: refused, nothing stored.
      const stale = JSON.parse(Buffer.from(v1.payload).toString("utf8")) as Record<string, Json>;
      delete stale.iss;
      delete stale.receipt_version;
      expect(await outcome(record(k, c, signedBytes(stale, 2, key)))).toBe(
        "receipt_content_changed",
      );
      expect(await list(k, id[k])).toHaveLength(1);

      const fresh = await input(k, c);
      expect(fresh).not.toEqual(stale);
      expect(await record(k, c, signedBytes(fresh, 2, key))).toBe(2);
      expect(await reason(k, id[k])).toBeNull();

      const rows = await list(k, id[k]);
      expect(rows.map((r) => [r.receiptVersion, r.kid])).toEqual([
        [2, key.kid],
        [1, key.kid],
      ]);
      const [r2, r1] = rows as [ReceiptSignatureRow, ReceiptSignatureRow];
      // Version 1 is the same stored row as before, and it still verifies over its own bytes.
      expect(Buffer.from(r1.payload).equals(Buffer.from(v1.payload))).toBe(true);
      expect(Buffer.from(r1.signature).equals(Buffer.from(v1.signature))).toBe(true);
      expect(await verifies(k, id[k], r1)).toBe(true);
      expect(await verifies(k, id[k], r2)).toBe(true);
      // Two different payloads; neither signature covers the other version's bytes.
      expect(Buffer.from(r1.payload).equals(Buffer.from(r2.payload))).toBe(false);
      expect([body(r1).receipt_version, body(r2).receipt_version]).toEqual([1, 2]);
      const pk = createPublicKey({
        key: { kty: "OKP", crv: "Ed25519", x: key.raw.toString("base64url") },
        format: "jwk",
      });
      expect(verify(null, r2.payload, pk, r1.signature)).toBe(false);
      expect(verify(null, r1.payload, pk, r2.signature)).toBe(false);
      // Nothing of the other tenant moved.
      expect(await orgRows(other)).toEqual(before);
    }
  });

  it("c: after a revocation queue_receipt_resign queues one re-sign job per affected action in its own org; a new key adds a signature over the same bytes; the other tenant does not move", async () => {
    const old = newKey(ISS_C);
    await addKey(old);
    const id = { A: await succeeded("A"), B: await succeeded("B") };
    for (const k of ["A", "B"] as const) expect(await signJob(k, id[k], 1, old)).toBe(1);
    // Controls: signed actions of both tenants by the key of ISS, which stays usable.
    const control = { A: await succeeded("A"), B: await succeeded("B") };
    for (const k of ["A", "B"] as const) expect(await signJob(k, control[k], 1, key)).toBe(1);
    const queuedResign = () =>
      queryRows<{ action_id: string; org_id: string }>(
        pg.admin,
        sql`select action_id::text, org_id::text from jobs
             where kind = 'receipt_resign' and status = 'queued' order by action_id`,
      );

    // Before the revocation nothing is stale.
    expect((await pg.adminPool.query("select queue_receipt_resign() as n")).rows).toEqual([
      { n: 0 },
    ]);
    await pg.adminPool.query("select revoke_receipt_signing_key($1, 'compromised')", [old.kid]);
    expect((await pg.adminPool.query("select queue_receipt_resign() as n")).rows).toEqual([
      { n: 2 },
    ]);
    expect(await queuedResign()).toEqual(
      [
        { action_id: id.A, org_id: ten.A.org },
        { action_id: id.B, org_id: ten.B.org },
      ].sort((x, y) => (x.action_id < y.action_id ? -1 : 1)),
    );
    // Run again: converges, nothing more.
    expect((await pg.adminPool.query("select queue_receipt_resign() as n")).rows).toEqual([
      { n: 0 },
    ]);
    // The revoked key's own signature still verifies cryptographically; its key reads revoked.
    const keysC = await listReceiptSigningKeys(pg.app, ISS_C);
    expect(keysC.map((x) => [x.kid, x.status])).toEqual([[old.kid, "revoked"]]);

    // Every other key of ISS_C is revoked, so the new key may be active at once (§2.7).
    const fresh = newKey(ISS_C);
    await addKey(fresh);
    const claimed = await claimAll("receipt_resign");
    expect(claimed.map((c) => c.actionId).sort()).toEqual([id.A, id.B].sort());

    for (const [k, other] of [
      ["A", "B"],
      ["B", "A"],
    ] as const) {
      const before = await orgRows(other);
      const otherJob = claimed.find((c) => c.actionId === id[other]) as Claim;
      const otherStatus = async () =>
        (
          await queryRows<{ status: string }>(
            pg.admin,
            sql`select status from jobs where id = ${otherJob.jobId}::uuid`,
          )
        )[0]?.status;
      const statusBefore = await otherStatus();
      const c = claimed.find((x) => x.actionId === id[k]) as Claim;
      // The re-sign job recomputes the payload from the database and stores the same version.
      expect(await record(k, c, signedBytes(await input(k, c), 1, fresh))).toBe(1);
      const rows = await list(k, id[k]);
      const byKid = (x: [number, string], y: [number, string]) => (x[1] < y[1] ? -1 : 1);
      expect(rows.map((r): [number, string] => [r.receiptVersion, r.kid]).sort(byKid)).toEqual(
        (
          [
            [1, old.kid],
            [1, fresh.kid],
          ] as [number, string][]
        ).sort(byKid),
      );
      const [x, y] = rows as [ReceiptSignatureRow, ReceiptSignatureRow];
      expect(Buffer.from(x.payload).equals(Buffer.from(y.payload))).toBe(true);
      for (const r of rows) expect(await verifies(k, id[k], r)).toBe(true);
      expect(await reason(k, id[k], ISS_C)).toBeNull();
      // Nothing of the other tenant moved: its rows and its re-sign job are as they were.
      expect(await orgRows(other)).toEqual(before);
      expect(await otherStatus()).toBe(statusBefore);
    }
    // The controls were never queued and keep their one signature.
    for (const k of ["A", "B"] as const)
      expect((await list(k, control[k])).map((r) => r.kid)).toEqual([key.kid]);
    expect((await pg.adminPool.query("select queue_receipt_resign() as n")).rows).toEqual([
      { n: 0 },
    ]);
  });

  it("d: an erased org's signatures are gone and its reader refuses; its pending job is receipt_org_erased; the other tenant keeps its signature and still signs", async () => {
    const c1 = await succeeded("C");
    const d1 = await succeeded("D");
    expect(await signJob("C", c1, 1, key)).toBe(1);
    expect(await signJob("D", d1, 1, key)).toBe(1);
    const dBefore = await orgRows("D");
    expect(dBefore).toHaveLength(1);
    // A second action of C, its signing job claimed when the erasure runs (erasure is not
    // blocked by signing jobs, ADR-018a §2.8).
    const c2 = await succeeded("C");
    const cc = await claimOf(c2);
    const pending = await input("C", cc);

    // The real erasure path: no dispatch job left open, the account locked, then erase_account.
    // claim_jobs claims every org's due dispatch jobs; finish_job ends only C's (app_org_visible).
    // The other orgs' claims stay held: deliberate and harmless, since this is the file's last case
    // and no later case claims dispatch jobs.
    await withOrg(pg.worker, ten.C.org, (tx) =>
      tx.execute(
        sql`select finish_job(d.job_id, 'done', d.claim_token)
              from claim_jobs(1000, ${T0.toISOString()}::timestamptz, 600, array['dispatch']) d`,
      ),
    );
    const [person] = await queryRows<{ id: string }>(
      pg.admin,
      sql`with p as (insert into people (id, email) values (gen_random_uuid(), 'owner@crs-c.example') returning id)
          insert into users (id, org_id, display_name, person_id)
          select gen_random_uuid(), ${ten.C.org}::uuid, 'owner', p.id from p returning person_id as id`,
    );
    await pg.adminPool.query("select lock_account($1::uuid, 'operator one', 'erasure request')", [
      ten.C.org,
    ]);
    await pg.adminPool.query(
      "select class from erase_account($1::uuid, 'operator one', 'request', false)",
      [person?.id],
    );
    expect(
      await queryRows(
        pg.admin,
        sql`select 1 from org_content_erasures where org_id = ${ten.C.org}::uuid`,
      ),
    ).toHaveLength(1);

    // C's signatures are deleted with its content; its reader refuses (LRR02) for both actions.
    expect(await orgRows("C")).toEqual([]);
    expect(await list("C", c1)).toEqual([]);
    for (const a of [c1, c2]) expect(await outcome(reason("C", a))).toBe("LRR02");
    // Another org learns nothing about the erasure: no such action, not LRR02.
    expect(await outcome(reason("D", c1))).toBe("P0002");
    // C's pending job can neither read its input nor store a signature.
    expect(await outcome(input("C", cc))).toBe("receipt_org_erased");
    expect(await outcome(record("C", cc, signedBytes(pending, 1, key)))).toBe("receipt_org_erased");
    expect(await orgRows("C")).toEqual([]);

    // D: its earlier signature is untouched and still verifies; a new action signs.
    expect(await orgRows("D")).toEqual(dBefore);
    const [dRow] = await list("D", d1);
    expect(await verifies("D", d1, dRow as ReceiptSignatureRow)).toBe(true);
    const d2 = await succeeded("D");
    expect(await signJob("D", d2, 1, key)).toBe(1);
    const [d2Row] = await list("D", d2);
    expect(await verifies("D", d2, d2Row as ReceiptSignatureRow)).toBe(true);
    expect(await reason("D", d2)).toBeNull();
  });
});
