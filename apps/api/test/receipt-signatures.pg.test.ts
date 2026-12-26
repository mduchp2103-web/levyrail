// REAL POSTGRES, ADR-018 §4 and ADR-018a §2.4 (spec §6.6d): `signatures[]` and `unsigned_reason` on
// the private receipt (`GET /v1/actions/{id}/receipt`) and the public one (`GET
// /public/receipts/{public_id}`). The signature is made through the worker's own writer
// (`receipt_sign_input`, `record_receipt_signature`); the API only rebuilds the compact JWS from
// the stored kid, payload and signature, which this test verifies with the key's public half.
// Tenants A and B, each with its own site, agent, user and keys: a tenant sees only its own
// signatures. Without `LEVYRAIL_RECEIPT_ISSUER` neither field is served.
import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify as edVerify,
} from "node:crypto";
import { PublicReceiptV1, ActionReceiptV1 } from "@levyrail/contracts/api";
import {
  actionEvents,
  actions,
  createApiKey,
  issueExecutionToken,
  jobs,
  setReceiptPublication,
  verificationResults,
  withOrg,
} from "@levyrail/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { T0, hex } from "../../../packages/db/test/action-fixtures.js";
import {
  type DelegatedTenant,
  delegatedTenant,
  reportDelegated,
} from "../../../packages/db/test/delegated-fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import { createApp } from "../src/index.js";
import { projectPublicReceipt } from "../src/public-receipt.js";
import { PEPPER, call } from "./actions-harness.js";

const CHECK_URL = "https://shop.example.com/orders/1234";
const ISS = "https://api.signed-receipts.example";
type Json = null | string | number | Json[] | { [k: string]: Json };
const jcs = (v: Json): string =>
  Array.isArray(v)
    ? `[${v.map(jcs).join(",")}]`
    : v !== null && typeof v === "object"
      ? `{${Object.keys(v)
          .sort()
          .map((k) => `${JSON.stringify(k)}:${jcs(v[k] ?? null)}`)
          .join(",")}}`
      : JSON.stringify(v);

const headerB64 = (k: string) =>
  Buffer.from(`{"alg":"EdDSA","kid":"${k}","typ":"levyrail-receipt+jws"}`).toString("base64url");

describePg("signed receipts on both receipts (ADR-018 §4, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: ReturnType<typeof createApp>;
  let noIssuer: ReturnType<typeof createApp>;
  let n = 0;
  type Claim = { job_id: string; claim_token: string; action_id: string };
  const claimed = new Map<string, Claim>();
  const pair = generateKeyPairSync("ed25519");
  const raw = Buffer.from(pair.publicKey.export({ format: "jwk" }).x ?? "", "base64url");
  const kid = `lr-202612-${createHash("sha256").update(raw).digest("hex").slice(0, 8)}`;

  beforeAll(async () => {
    pgx = await freshPostgres();
    await pgx.adminPool.query("select add_receipt_signing_key($1, $2, $3)", [kid, raw, ISS]);
    app = createApp({ db: pgx.app, apiKey: { pepper: PEPPER }, receiptIssuer: ISS });
    noIssuer = createApp({ db: pgx.app, apiKey: { pepper: PEPPER } });
  });
  afterAll(async () => {
    await pgx.close();
  });

  interface Made {
    action: string;
    readKey: string;
  }

  /**
   * A delegated `http.request` that declares one `http_check`, proposed through the API, approved
   * by a person, given its token, reported `succeeded`, and verified by one public page read (the
   * rows and the event as `recordVerification` writes them).
   */
  const made = async (t: DelegatedTenant): Promise<Made> => {
    const agent = await createApiKey(pgx.admin, t.org, ["actions:write", "actions:read"], {
      pepper: PEPPER,
      agentId: t.agent,
    });
    const human = await createApiKey(pgx.admin, t.org, ["approvals:decide", "actions:read"], {
      pepper: PEPPER,
      userId: t.user,
    });
    const proposed = await call(
      app,
      "POST",
      "/v1/actions",
      agent.key,
      {
        type: "http.request",
        payload: {
          method: "POST",
          url: "https://api.example.com/v1/orders",
          summary: `Create order of ${t.org}`,
          verification: { check: "http_check", url: CHECK_URL, expect: { status: 200 } },
        },
        estimate: { amount_micros: "1000", currency: "USD" },
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      },
      `k-${String(++n)}`,
    );
    expect(proposed.status).toBe(201);
    const p = (await proposed.json()) as { action_id: string; snapshot_hash: string };
    const decided = await call(app, "POST", `/v1/approvals/${p.action_id}/decision`, human.key, {
      decision: "approve",
      snapshot_hash: p.snapshot_hash,
    });
    expect([200, 201]).toContain(decided.status);
    const tokenId = crypto.randomUUID();
    const tokenHash = hex(`token:${p.action_id}`);
    await withOrg(pgx.app, t.org, (tx) =>
      issueExecutionToken(tx, {
        actionId: p.action_id,
        tokenId,
        apiKeyId: agent.id,
        kid: "k1",
        tokenHash,
        expiresAt: new Date(Math.floor(Date.now() / 1000) * 1000 + 300_000),
        idempotencyKey: `issue:${p.action_id}`,
      }),
    );
    await reportDelegated(
      pgx.app,
      { org: t.org, key: agent.id, action: p.action_id, op: "", tokenId, tokenHash },
      "succeeded",
    );
    await verify(t, p.action_id, "public");
    const reader = await createApiKey(pgx.admin, t.org, ["actions:read", "receipts:read"], {
      pepper: PEPPER,
      userId: t.user,
    });
    return { action: p.action_id, readKey: reader.key };
  };

  /** One verifier run with one passing page read of this address class, and its event. */
  const verify = (
    t: DelegatedTenant,
    actionId: string,
    addressClass: "public" | "dev_allowed",
    at: Date = T0,
  ) =>
    withOrg(pgx.admin, t.org, async (tx) => {
      const [job] = await tx
        .insert(jobs)
        .values({ orgId: t.org, kind: "verify", actionId, runAfter: T0 })
        .returning();
      const [row] = await tx
        .insert(verificationResults)
        .values({
          orgId: t.org,
          actionId,
          jobId: job?.id ?? "",
          check: "http_check",
          result: "pass",
          addressClass,
          evidence: {
            fetched_at: at.toISOString(),
            url: CHECK_URL,
            final_url: CHECK_URL,
            redirects: [],
            http_status: 200,
            body_bytes: 10,
            body_sha256: hex(`body:${actionId}`),
            expected: { status: 200 },
            checks: { status: true, body_contains: null, body_sha256: null },
            error: null,
          },
          checkedAt: at,
        })
        .returning();
      const [a] = await tx.select().from(actions).where(eq(actions.id, actionId));
      await tx.insert(actionEvents).values({
        orgId: t.org,
        actionId,
        axis: "verification",
        fromStatus: a?.verificationStatus ?? "",
        toStatus: "VERIFIED",
        actorKind: "system",
        source: "verifier",
        data: { results: [row?.id ?? ""] },
        occurredAt: at,
      });
      await tx.execute(sql`select finish_job(${job?.id ?? ""}::uuid, 'cancelled', null)`);
    });

  /** The selection, by a person of the action's own org (as the publication route makes it). */
  const publish = async (t: DelegatedTenant, actionId: string, on: boolean) =>
    (
      await withOrg(pgx.app, t.org, (tx) =>
        setReceiptPublication(tx, { actionId, userId: t.user, public: on }),
      )
    ).publicId;

  /** Signs the action's current content once, as the worker does, and returns the payload. */
  const signIt = async (t: DelegatedTenant, actionId: string, version: number) => {
    // claim_jobs is cross-org: one call claims every due job, so keep what it returned.
    if (!claimed.has(actionId)) {
      const claims = await withOrg(pgx.worker, t.org, (tx) =>
        queryRows<Claim>(
          tx,
          sql`select job_id, claim_token, action_id from claim_jobs(1000, clock_timestamp(), 600, array['receipt_sign'])`,
        ),
      );
      for (const x of claims) claimed.set(x.action_id, x);
    }
    // One open signing job per action: a claim is used once, a later version needs a later job.
    const c = claimed.get(actionId);
    if (c === undefined) throw new Error("no receipt_sign job was claimed");
    claimed.delete(actionId);
    const [p] = await withOrg(pgx.worker, t.org, (tx) =>
      queryRows<{ p: Record<string, Json> }>(
        tx,
        sql`select receipt_sign_input(${c.job_id}::uuid, ${c.claim_token}::uuid) as p`,
      ),
    );
    const payload = Buffer.from(
      jcs({ ...(p?.p ?? {}), iss: ISS, receipt_version: version }),
      "utf8",
    );
    await withOrg(pgx.worker, t.org, (tx) =>
      tx.execute(
        sql`select record_receipt_signature(${c.job_id}::uuid, ${c.claim_token}::uuid, ${payload},
              ${createHash("sha256").update(payload).digest()}, ${kid},
              ${sign(null, Buffer.from(`${headerB64(kid)}.${payload.toString("base64url")}`, "ascii"), pair.privateKey)}, clock_timestamp())`,
      ),
    );
    return payload;
  };

  const private_ = async (m: Made, a = app) =>
    a.request(`/v1/actions/${m.action}/receipt`, {
      headers: { authorization: `Bearer ${m.readKey}` },
    });

  /** Checks a compact JWS the way a verifier would: header, payload bytes and the signature. */
  const checkJws = (jws: string, payload: Buffer) => {
    const [h, p, s] = jws.split(".");
    expect(Buffer.from(h ?? "", "base64url").toString("utf8")).toBe(
      `{"alg":"EdDSA","kid":"${kid}","typ":"levyrail-receipt+jws"}`,
    );
    expect(Buffer.from(p ?? "", "base64url").equals(payload)).toBe(true);
    expect(
      edVerify(
        null,
        Buffer.from(`${h ?? ""}.${p ?? ""}`, "ascii"),
        createPublicKey(pair.publicKey.export({ format: "pem", type: "spki" })),
        Buffer.from(s ?? "", "base64url"),
      ),
    ).toBe(true);
  };

  it("serves an unsigned action as signatures [] with not_signed_yet, on both receipts", async () => {
    const t = await delegatedTenant(pgx, `SgU${String(++n)}`, 1_000_000n, { personOwner: true });
    const m = await made(t);
    const priv = ActionReceiptV1.parse(await (await private_(m)).json());
    expect(priv.signatures).toEqual([]);
    expect(priv.unsigned_reason).toBe("not_signed_yet");
    const publicId = await publish(t, m.action, true);
    const pub = PublicReceiptV1.parse(
      await (await app.request(`/public/receipts/${publicId}`)).json(),
    );
    expect(pub.signatures).toEqual([]);
    expect(pub.unsigned_reason).toBe("not_signed_yet");
  });

  it("serves the compact JWS of a signed action, verified with the key, on both receipts; unsigned_reason null", async () => {
    const t = await delegatedTenant(pgx, `SgS${String(++n)}`, 1_000_000n, { personOwner: true });
    const m = await made(t);
    const payload = await signIt(t, m.action, 1);
    const priv = ActionReceiptV1.parse(await (await private_(m)).json());
    expect(priv.unsigned_reason).toBeNull();
    expect(priv.signatures).toHaveLength(1);
    const [s] = priv.signatures ?? [];
    expect([s?.receipt_version, s?.kid]).toEqual([1, kid]);
    checkJws(s?.jws ?? "", payload);
    const publicId = await publish(t, m.action, true);
    const pub = PublicReceiptV1.parse(
      await (await app.request(`/public/receipts/${publicId}`)).json(),
    );
    expect(pub.unsigned_reason).toBeNull();
    expect(pub.signatures).toEqual(priv.signatures);
  });

  it("shows a tenant only its own signatures; another tenant's key gets the generic 404", async () => {
    const a = await delegatedTenant(pgx, `SgA${String(++n)}`, 1_000_000n, { personOwner: true });
    const b = await delegatedTenant(pgx, `SgB${String(++n)}`, 1_000_000n, { personOwner: true });
    const ma = await made(a);
    const mb = await made(b);
    const pa = await signIt(a, ma.action, 1);
    // B's action is not signed yet: B sees [], never A's row.
    const seenB = ActionReceiptV1.parse(await (await private_(mb)).json());
    expect(seenB.signatures).toEqual([]);
    expect(seenB.unsigned_reason).toBe("not_signed_yet");
    const pb = await signIt(b, mb.action, 1);
    const seenA = ActionReceiptV1.parse(await (await private_(ma)).json());
    const seenB2 = ActionReceiptV1.parse(await (await private_(mb)).json());
    expect(seenA.signatures).toHaveLength(1);
    expect(seenB2.signatures).toHaveLength(1);
    checkJws(seenA.signatures?.[0]?.jws ?? "", pa);
    checkJws(seenB2.signatures?.[0]?.jws ?? "", pb);
    expect(seenA.signatures?.[0]?.jws).not.toBe(seenB2.signatures?.[0]?.jws);
    // B's key asks for A's action: the same 404 as an unknown id, and no signature in the body.
    const cross = await private_({ action: ma.action, readKey: mb.readKey });
    expect(cross.status).toBe(404);
    expect(await cross.text()).not.toContain("jws");
  });

  it("serves neither field when the API has no issuer", async () => {
    const t = await delegatedTenant(pgx, `SgN${String(++n)}`, 1_000_000n, { personOwner: true });
    const m = await made(t);
    await signIt(t, m.action, 1);
    const body = (await (await private_(m, noIssuer)).json()) as Record<string, unknown>;
    expect(ActionReceiptV1.safeParse(body).success).toBe(true);
    expect(Object.hasOwn(body, "signatures")).toBe(false);
    expect(Object.hasOwn(body, "unsigned_reason")).toBe(false);
    const publicId = await publish(t, m.action, true);
    const pub = (await (await noIssuer.request(`/public/receipts/${publicId}`)).json()) as Record<
      string,
      unknown
    >;
    expect(PublicReceiptV1.safeParse(pub).success).toBe(true);
    expect(Object.hasOwn(pub, "signatures")).toBe(false);
    expect(Object.hasOwn(pub, "unsigned_reason")).toBe(false);
  });

  it("a receipt whose content moved after signing keeps its older signature and says not_signed_yet; a second version is listed first", async () => {
    const t = await delegatedTenant(pgx, `SgM${String(++n)}`, 1_000_000n, { personOwner: true });
    const other = await delegatedTenant(pgx, `SgO${String(++n)}`, 1_000_000n, {
      personOwner: true,
    });
    const m = await made(t);
    const mo = await made(other);
    const p1 = await signIt(t, m.action, 1);
    await signIt(other, mo.action, 1);
    const publicId = await publish(t, m.action, true);
    const publicIdOther = await publish(other, mo.action, true);
    const pubOtherBefore: unknown = await (
      await app.request(`/public/receipts/${publicIdOther}`)
    ).json();
    // A second verification changes the content: version 1 stays, the current content is not signed.
    await verify(t, m.action, "public", new Date(T0.getTime() + 5000));
    const priv = ActionReceiptV1.parse(await (await private_(m)).json());
    expect(priv.signatures).toHaveLength(1);
    expect(priv.unsigned_reason).toBe("not_signed_yet");
    checkJws(priv.signatures?.[0]?.jws ?? "", p1);
    const pub = PublicReceiptV1.parse(
      await (await app.request(`/public/receipts/${publicId}`)).json(),
    );
    expect(pub.signatures).toEqual(priv.signatures);
    expect(pub.unsigned_reason).toBe("not_signed_yet");
    // Version 2 is signed: both versions are listed, newest first, and the content is signed.
    const p2 = await signIt(t, m.action, 2);
    const both = ActionReceiptV1.parse(await (await private_(m)).json());
    expect(both.unsigned_reason).toBeNull();
    expect(both.signatures?.map((x) => x.receipt_version)).toEqual([2, 1]);
    checkJws(both.signatures?.[0]?.jws ?? "", p2);
    checkJws(both.signatures?.[1]?.jws ?? "", p1);
    const pub2 = PublicReceiptV1.parse(
      await (await app.request(`/public/receipts/${publicId}`)).json(),
    );
    expect(pub2.signatures).toEqual(both.signatures);
    expect(pub2.unsigned_reason).toBeNull();
    // The other tenant's public receipt did not move.
    expect(await (await app.request(`/public/receipts/${publicIdOther}`)).json()).toEqual(
      pubOtherBefore,
    );
  });

  const reasonOf = async (m: Made, a = app) => {
    const r = ActionReceiptV1.parse(await (await private_(m, a)).json());
    return { reason: r.unsigned_reason, signatures: r.signatures };
  };
  /** Setup only, as the owner with the jobs guard off: no signing job of the action is pending. */
  const noSigningJob = (actionId: string) =>
    pgx.adminPool.query(`begin;
      alter table jobs disable trigger user;
      update jobs set status = 'cancelled', lease_until = null, claim_token = null
       where action_id = '${actionId}' and kind in ('receipt_sign', 'receipt_resign')
         and status in ('queued', 'claimed');
      alter table jobs enable trigger user;
      commit;`);

  it("serves each unsigned reason on the private receipt, parsed with the contract: sandbox, held for review beside an older signature, before signing started", async () => {
    // sandbox: a sandbox action is never signed
    const ts = await delegatedTenant(pgx, `SgX${String(++n)}`, 1_000_000n, { personOwner: true });
    const msb = await made(ts);
    await pgx.adminPool.query(`begin;
      alter table actions disable trigger user;
      update actions set sandbox = true where id = '${msb.action}';
      alter table actions enable trigger user;
      commit;`);
    expect(await reasonOf(msb)).toEqual({ reason: "sandbox", signatures: [] });
    // held for review beside an older signature: the content moved and the stored basis is ahead of
    // the action's (setup only, as the owner), which the writer would refuse as drift
    const th = await delegatedTenant(pgx, `SgH${String(++n)}`, 1_000_000n, { personOwner: true });
    const mh = await made(th);
    await signIt(th, mh.action, 1);
    await verify(th, mh.action, "public", new Date(T0.getTime() + 7000));
    expect((await reasonOf(mh)).reason).toBe("not_signed_yet");
    await pgx.adminPool.query(`begin;
      alter table receipt_signatures disable trigger user;
      update receipt_signatures set basis_event_seq = basis_event_seq + 100 where action_id = '${mh.action}';
      alter table receipt_signatures enable trigger user;
      commit;`);
    const held = await reasonOf(mh);
    expect(held.reason).toBe("held_for_review");
    expect(held.signatures).toHaveLength(1);
    const heldPublic = await publish(th, mh.action, true);
    const hp = PublicReceiptV1.parse(
      await (await app.request(`/public/receipts/${heldPublic}`)).json(),
    );
    expect(hp.unsigned_reason).toBe("held_for_review");
    expect(hp.signatures).toHaveLength(1);
    // before signing started: an issuer with no key yet, and no signing job pending
    const tb = await delegatedTenant(pgx, `SgB${String(++n)}`, 1_000_000n, { personOwner: true });
    const mb = await made(tb);
    await noSigningJob(mb.action);
    const noKey = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      receiptIssuer: "https://api.no-key-yet.example",
    });
    expect(await reasonOf(mb, noKey)).toEqual({
      reason: "before_signing_started",
      signatures: [],
    });
    // the same action under an issuer that has a key: not signed yet
    expect((await reasonOf(mb)).reason).toBe("not_signed_yet");
  });

  it("the public projection fails closed on the signing fields: both or neither, never a non-public reason", async () => {
    const t = await delegatedTenant(pgx, `SgP${String(++n)}`, 1_000_000n, { personOwner: true });
    const m = await made(t);
    await signIt(t, m.action, 1);
    const priv = ActionReceiptV1.parse(await (await private_(m)).json());
    const base = projectPublicReceipt(priv);
    expect(base?.signatures).toEqual(priv.signatures);
    expect(base?.unsigned_reason).toBeNull();
    const forced = (over: Record<string, unknown>) => ({ ...priv, ...over }) as ActionReceiptV1;
    // one field alone is left out, never copied half
    const sigsOnly = projectPublicReceipt(forced({ unsigned_reason: undefined }));
    expect(sigsOnly).not.toBeNull();
    expect(Object.hasOwn(sigsOnly ?? {}, "signatures")).toBe(false);
    expect(Object.hasOwn(sigsOnly ?? {}, "unsigned_reason")).toBe(false);
    const reasonOnly = projectPublicReceipt(forced({ signatures: undefined }));
    expect(reasonOnly).not.toBeNull();
    expect(Object.hasOwn(reasonOnly ?? {}, "signatures")).toBe(false);
    expect(Object.hasOwn(reasonOnly ?? {}, "unsigned_reason")).toBe(false);
    // a reason a public receipt never has: the whole receipt is refused (the route's generic 404)
    for (const reason of ["sandbox", "test_network"])
      expect(
        projectPublicReceipt(forced({ signatures: [], unsigned_reason: reason })),
        reason,
      ).toBeNull();
  });

  it("serves the receipt without both fields, and logs without detail, when they cannot be read", async () => {
    const t = await delegatedTenant(pgx, `SgR${String(++n)}`, 1_000_000n, { personOwner: true });
    const m = await made(t);
    await signIt(t, m.action, 1);
    const publicId = await publish(t, m.action, true);
    const logged: unknown[][] = [];
    const logApp = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      receiptIssuer: ISS,
      logger: { error: (...a: unknown[]) => void logged.push(a) },
    });
    // Setup only, as the owner: the runtime role cannot run the reader (a database error that would
    // abort the snapshot transaction without a savepoint).
    await pgx.adminPool.query(
      "revoke execute on function receipt_unsigned_reason(uuid, text) from levyrail_app",
    );
    try {
      const priv = await private_(m, logApp);
      expect(priv.status).toBe(200);
      const body = (await priv.json()) as Record<string, unknown>;
      expect(ActionReceiptV1.safeParse(body).success).toBe(true);
      expect(Object.hasOwn(body, "signatures")).toBe(false);
      expect(Object.hasOwn(body, "unsigned_reason")).toBe(false);
      const pub = await logApp.request(`/public/receipts/${publicId}`);
      expect(pub.status).toBe(200);
      const pubBody = (await pub.json()) as Record<string, unknown>;
      expect(PublicReceiptV1.safeParse(pubBody).success).toBe(true);
      expect(Object.hasOwn(pubBody, "signatures")).toBe(false);
      // two fixed lines, no error object, no id, no SQL
      expect(logged).toEqual([
        ["receipt: the signing fields could not be read"],
        ["public receipt: the signing fields could not be read"],
      ]);
    } finally {
      await pgx.adminPool.query(
        "grant execute on function receipt_unsigned_reason(uuid, text) to levyrail_app",
      );
    }
    // restored: the fields are served again
    expect((await reasonOf(m)).reason).toBeNull();
  });

  it("an erased org's receipt carries neither field (no oracle), the other tenant's is unchanged", async () => {
    const a = await delegatedTenant(pgx, `SgE${String(++n)}`, 1_000_000n, { personOwner: true });
    const b = await delegatedTenant(pgx, `SgF${String(++n)}`, 1_000_000n, { personOwner: true });
    const ma = await made(a);
    const mb = await made(b);
    await signIt(a, ma.action, 1);
    await signIt(b, mb.action, 1);
    const beforeB: unknown = await (await private_(mb)).json();
    const publicIdA = await publish(a, ma.action, true);
    const publicIdB = await publish(b, mb.action, true);
    const pubBBefore: unknown = await (await app.request(`/public/receipts/${publicIdB}`)).json();
    expect(
      PublicReceiptV1.parse(await (await app.request(`/public/receipts/${publicIdA}`)).json())
        .signatures,
    ).toHaveLength(1);
    expect(ActionReceiptV1.parse(await (await private_(ma)).json()).signatures).toHaveLength(1);
    // As `erase_account()` does it: lock, marker, redaction.
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`select erasure_lock(${a.org}::uuid)`);
      await tx.execute(
        sql`with p as (insert into people (id, email) values (gen_random_uuid(), 'gone-' || ${a.org} || '@example.test') returning id),
                 q as (insert into erasure_requests (id, person_id, org_ids, email_sha256, requested_by, reason, counts)
                       select gen_random_uuid(), p.id, array[${a.org}]::uuid[], ${"ef".repeat(32)}, 'op', 'asked', '{}'::jsonb from p returning id)
            insert into org_content_erasures (org_id, erased_at, erasure_request_id)
            select ${a.org}::uuid, now(), q.id from q`,
      );
      await tx.execute(sql`select * from erasure_redact(${a.org}::uuid)`);
    });
    const res = await private_(ma);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(ActionReceiptV1.safeParse(body).success).toBe(true);
    expect(Object.hasOwn(body, "signatures")).toBe(false);
    expect(Object.hasOwn(body, "unsigned_reason")).toBe(false);
    expect(await (await private_(mb)).json()).toEqual(beforeB);
    // The public link of the erased org's action is the generic 404 with no signature in it.
    const pubA = await app.request(`/public/receipts/${publicIdA}`);
    expect(pubA.status).toBe(404);
    expect(await pubA.text()).not.toContain("jws");
    expect(await (await app.request(`/public/receipts/${publicIdB}`)).json()).toEqual(pubBBefore);
  });
});
