// CRITICAL PATH: signed receipts with the worker's own signing job, wired (ADR-018 §4–§6,
// ADR-018a §2.2–§2.5, §4 tests 5 and 7; PR 3b-ii, #1463 and #1487). Real Postgres and the runtime
// roles. Actions are proposed and approved through the API; their token, delegated report and
// verification are database fixtures (the report route and the verifier have their own tests). The
// signing is the real thing: the worker's `SigningGate` and `runReceiptSign` with a key it reads from
// its environment, both receipts as the API serves them, the keys route, and the SDK's
// `verifyReceiptSignatures`.
// Each case has its own issuer, key and pair of tenants, so a revocation in one touches no other.
// claim_jobs is cross-org: claims are held by kind and action until their case uses them.
import { createHash, generateKeyPairSync } from "node:crypto";
import {
  type ClaimedJob,
  actionEvents,
  actions,
  claimJobs,
  createApiKey,
  issueExecutionToken,
  jobs,
  listReceiptSigningKeys,
  setReceiptPublication,
  verificationResults,
  withOrg,
} from "@levyrail/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createApp } from "../../apps/api/src/index.js";
import { PEPPER, call } from "../../apps/api/test/actions-harness.js";
import { type SigningDeps, runReceiptSign } from "../../apps/worker/src/receipt-sign-job.js";
import { SigningGate, readSigningConfig } from "../../apps/worker/src/receipt-signing.js";
import { T0, hex } from "../../packages/db/test/action-fixtures.js";
import {
  type DelegatedTenant,
  delegatedTenant,
  reportDelegated,
} from "../../packages/db/test/delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../packages/db/test/pg.js";
import { verifyReceiptSignatures } from "../../packages/sdk-ts/src/index.js";

const CHECK_URL = "https://api.example.com/orders/1234";
type Side = "A" | "B";
const SIDES = ["A", "B"] as const;
type Key = { kid: string; raw: Buffer; b64: string; iss: string };
type App = ReturnType<typeof createApp>;
interface Made {
  action: string;
  readKey: string;
}
type Receipt = Record<string, unknown> & {
  signatures?: unknown[];
  unsigned_reason?: string | null;
};

/** An Ed25519 key with its ADR-018a §2.1 `kid`, and the private half as the worker reads it. */
const newKey = (iss: string): Key => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url");
  const kid = `lr-202612-${createHash("sha256").update(raw).digest("hex").slice(0, 8)}`;
  const b64 = privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  return { kid, raw, b64, iss };
};

describePg("signed receipts — the worker's job, wired, two tenants (ADR-018a §2.5)", () => {
  let pg: FreshPostgres;
  let n = 0;

  beforeAll(async () => {
    pg = await freshPostgres();
  });
  afterAll(async () => {
    await pg.close();
  });

  const addKey = (k: Key) =>
    pg.adminPool.query("select add_receipt_signing_key($1, $2, $3)", [k.kid, k.raw, k.iss]);
  const revoke = (k: Key) =>
    pg.adminPool.query("select revoke_receipt_signing_key($1, 'compromised')", [k.kid]);
  const appFor = (iss?: string): App =>
    createApp({
      db: pg.app,
      apiKey: { pepper: PEPPER },
      ...(iss === undefined ? {} : { receiptIssuer: iss }),
    });
  const tenants = async (): Promise<Record<Side, DelegatedTenant>> => ({
    A: await delegatedTenant(pg, `RwA${String(++n)}`, 1_000_000n),
    B: await delegatedTenant(pg, `RwB${String(++n)}`, 1_000_000n),
  });

  /** The worker's gate as `main()` builds it, from the three variables, checked against the row. */
  const signer = async (k: Key, lines: string[]): Promise<SigningDeps> => {
    const gate = new SigningGate(
      readSigningConfig(
        {
          LEVYRAIL_RECEIPT_SIGNING_KEY: k.b64,
          LEVYRAIL_RECEIPT_SIGNING_KID: k.kid,
          LEVYRAIL_RECEIPT_ISSUER: k.iss,
        },
        "production",
      ),
      (l) => lines.push(l),
    );
    await gate.refresh(pg.worker, new Date());
    return { gate, log: (l) => lines.push(l) };
  };

  const held = new Map<string, ClaimedJob>();
  /** This action's signing job of the kind, from one cross-org claim (others are held for later). */
  const claimOf = async (
    actionId: string,
    kind: "receipt_sign" | "receipt_resign" = "receipt_sign",
  ): Promise<ClaimedJob> => {
    // run_after is the database clock at enqueue: claim a little ahead of this process's clock.
    for (const j of await claimJobs(pg.worker, new Date(Date.now() + 2000), 600, 1000, [
      "receipt_sign",
      "receipt_resign",
    ])) {
      // One open job per kind and action (the partial unique index): a second one is a bug here.
      if (held.has(`${j.kind}:${j.actionId}`)) throw new Error("two open jobs of one kind");
      held.set(`${j.kind}:${j.actionId}`, j);
    }
    const mine = held.get(`${kind}:${actionId}`);
    if (mine === undefined) throw new Error(`no ${kind} job was claimed for the action`);
    held.delete(`${kind}:${actionId}`);
    return mine;
  };
  const run = (s: SigningDeps, j: ClaimedJob) => runReceiptSign(pg.worker, s, j, () => new Date());

  /** One verifier run with one passing public page read, and its event (as the verifier writes). */
  const verify = (t: DelegatedTenant, actionId: string, at: Date = T0) =>
    withOrg(pg.admin, t.org, async (tx) => {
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
          addressClass: "public",
          evidence: {
            fetched_at: at.toISOString(),
            url: CHECK_URL,
            final_url: CHECK_URL,
            redirects: [],
            http_status: 200,
            body_bytes: 10,
            body_sha256: hex(`body:${actionId}:${at.toISOString()}`),
            expected: { status: 200, body_contains: true, body_sha256: false },
            checks: { status: true, body_contains: true, body_sha256: null },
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

  /**
   * A delegated `http.request` proposed and approved through the API; its token, the `succeeded`
   * report and one passing verification are fixtures. Its terminal events queue one `receipt_sign`.
   */
  const made = async (app: App, t: DelegatedTenant): Promise<Made> => {
    const agent = await createApiKey(pg.admin, t.org, ["actions:write", "actions:read"], {
      pepper: PEPPER,
      agentId: t.agent,
    });
    const human = await createApiKey(pg.admin, t.org, ["approvals:decide", "actions:read"], {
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
          verification: {
            check: "http_check",
            url: CHECK_URL,
            expect: { status: 200, body_contains: "1234" },
          },
        },
        estimate: { amount_micros: "1000", currency: "USD" },
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      },
      `rw-${String(++n)}`,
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
    await withOrg(pg.app, t.org, (tx) =>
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
      pg.app,
      { org: t.org, key: agent.id, action: p.action_id, op: "", tokenId, tokenHash },
      "succeeded",
    );
    await verify(t, p.action_id);
    const reader = await createApiKey(pg.admin, t.org, ["actions:read", "receipts:read"], {
      pepper: PEPPER,
      userId: t.user,
    });
    return { action: p.action_id, readKey: reader.key };
  };

  const privateOf = async (app: App, m: Made, readKey = m.readKey) =>
    app.request(`/v1/actions/${m.action}/receipt`, {
      headers: { authorization: `Bearer ${readKey}` },
    });
  const privateBody = async (app: App, m: Made): Promise<Receipt> => {
    const r = await privateOf(app, m);
    expect(r.status).toBe(200);
    return (await r.json()) as Receipt;
  };
  /** The public receipt, after a person of the action's own org selects it for publication. */
  const publicBody = async (app: App, t: DelegatedTenant, m: Made): Promise<Receipt> => {
    const { publicId } = await withOrg(pg.app, t.org, (tx) =>
      setReceiptPublication(tx, { actionId: m.action, userId: t.user, public: true }),
    );
    const r = await app.request(`/public/receipts/${publicId}`);
    expect(r.status).toBe(200);
    return (await r.json()) as Receipt;
  };
  const jwksOf = async (app: App): Promise<unknown> => {
    const r = await app.request("/.well-known/levyrail-receipt-keys.json");
    expect(r.status).toBe(200);
    return r.json();
  };
  /**
   * The issuer's key set as a verifier keeps a saved copy of it: every key, the revoked ones too,
   * with its status. The keys route answers 503 while a key of the issuer is revoked, until a
   * revoked key can carry `untrusted_from` (#1401), so the cases with a revocation read the rows.
   */
  const savedJwks = async (iss: string) => ({
    issuer: iss,
    keys: (await listReceiptSigningKeys(pg.app, iss)).map((k) => ({
      kty: "OKP",
      crv: "Ed25519",
      alg: "EdDSA",
      kid: k.kid,
      x: Buffer.from(k.publicKey).toString("base64url"),
      status: k.status,
      retired_at: k.retiredAt?.toISOString() ?? null,
      revoked_at: k.revokedAt?.toISOString() ?? null,
    })),
  });
  /** No line carries the private key: the PKCS#8 text, or its 32-byte seed in any usual encoding. */
  const keyFree = (lines: readonly string[], k: Key) => {
    const seed = Buffer.from(k.b64, "base64").subarray(16);
    const text = lines.join("\n");
    for (const x of [
      k.b64.slice(16, 48),
      seed.toString("base64url"),
      seed.toString("base64"),
      seed.toString("hex"),
    ])
      expect(text).not.toContain(x);
  };
  /**
   * ADR-018 §5 (with `untrusted_from`, amended by ADR-023 §4.3): a served key set holds `issuer` and
   * `keys` only, and each key exactly these public members: never a private member (`d`, or
   * RSA-style `p`, `q`, `dp`…), never more.
   */
  const JWK_MEMBERS = [
    "activated_at",
    "alg",
    "created_at",
    "crv",
    "kid",
    "kty",
    "retired_at",
    "revoked_at",
    "status",
    "untrusted_from",
    "use",
    "x",
  ];
  const publicOnly = (jwks: unknown, k: Key) => {
    const set = jwks as { keys?: unknown };
    expect(Object.keys(jwks as object).sort()).toEqual(["issuer", "keys"]);
    expect(Array.isArray(set.keys)).toBe(true);
    for (const key of set.keys as object[]) expect(Object.keys(key).sort()).toEqual(JWK_MEMBERS);
    keyFree([JSON.stringify(jwks)], k);
  };
  const drifts = (lines: readonly string[]) => lines.filter((l) => l.startsWith("receipt_drift"));
  const jobRow = async (id: string) =>
    (
      await pg.adminPool.query<{ status: string; run_after: Date }>(
        "select status, run_after from jobs where id = $1",
        [id],
      )
    ).rows[0];

  it("e: the worker's own job signs A's and B's receipts; both receipts carry the JWS; the SDK verdict is valid on each tenant's own receipt and never with the other tenant's signature", async () => {
    const k = newKey("https://api.wired-sign.example");
    await addKey(k);
    const app = appFor(k.iss);
    const ten = await tenants();
    const lines: string[] = [];
    const s = await signer(k, lines);
    expect(s.gate.on).toBe(true);
    const m = { A: await made(app, ten.A), B: await made(app, ten.B) };
    for (const x of SIDES) expect(await run(s, await claimOf(m[x].action))).toBe("signed");

    const jwks = await jwksOf(app);
    const priv = {} as Record<Side, Receipt>;
    for (const x of SIDES) {
      priv[x] = await privateBody(app, m[x]);
      expect(priv[x].unsigned_reason).toBeNull();
      expect(priv[x].signatures).toHaveLength(1);
      const v = await verifyReceiptSignatures(priv[x], jwks, { expectedIssuer: k.iss });
      expect([v.result, v.receipt_version, v.kid, v.earlier_revoked]).toEqual([
        "valid",
        1,
        k.kid,
        false,
      ]);
      expect(v.payload?.action_id).toBe(m[x].action);
      expect(v.payload?.iss).toBe(k.iss);
      // The public receipt carries the same signatures, and they check out against it.
      const pub = await publicBody(app, ten[x], m[x]);
      expect(pub.signatures).toEqual(priv[x].signatures);
      expect(pub.unsigned_reason).toBeNull();
      expect((await verifyReceiptSignatures(pub, jwks, { expectedIssuer: k.iss })).result).toBe(
        "valid",
      );
    }
    // One tenant's signature on the other's receipt never verifies as signed.
    for (const [x, y] of [
      ["A", "B"],
      ["B", "A"],
    ] as const) {
      const swapped = { ...priv[x], signatures: priv[y].signatures };
      const v = await verifyReceiptSignatures(swapped, jwks, { expectedIssuer: k.iss });
      expect(v.result).toBe("malformed");
      expect(v.payload).toBeUndefined();
    }
    // Another tenant's reader gets the generic 404 for A's receipt, and nothing of A's signature.
    const crossed = await privateOf(app, m.A, m.B.readKey);
    expect(crossed.status).toBe(404);
    expect(JSON.stringify(await crossed.json())).not.toContain(k.kid);
    // A wrong issuer is never valid, even with every byte the same.
    expect(
      (await verifyReceiptSignatures(priv.A, jwks, { expectedIssuer: "https://other.example" }))
        .result,
    ).toBe("wrong_issuer");
    // No failure was logged, and the key appears in no line.
    expect(lines.filter((l) => /^receipt_(drift|signing_unavailable|held)/.test(l))).toEqual([]);
    keyFree(lines, k);
    // The saved key set the later cases use has the route's shape for the same keys.
    expect(jwks).toMatchObject(await savedJwks(k.iss));
    // The served set is public only, and the check itself refuses a set with one private member.
    publicOnly(jwks, k);
    const keys = (jwks as { keys: object[] }).keys;
    const withD = { ...(jwks as object), keys: [{ ...keys[0], d: "AAAA" }, ...keys.slice(1)] };
    expect(() => {
      publicOnly(withD, k);
    }).toThrow();
    const seed = Buffer.from(k.b64, "base64").subarray(16).toString("base64url");
    const leaked = { ...(jwks as object), keys: [{ ...keys[0], kid: seed }, ...keys.slice(1)] };
    expect(() => {
      publicOnly(leaked, k);
    }).toThrow();
  });

  it("f: a key revoked while the worker runs: the record is refused (receipt_key_unusable), signing turns off, both tenants' jobs wait an hour, nothing is signed, and both receipts say signatures [] not_signed_yet", async () => {
    const k = newKey("https://api.wired-revoked.example");
    await addKey(k);
    const app = appFor(k.iss);
    const ten = await tenants();
    const lines: string[] = [];
    const s = await signer(k, lines);
    expect(s.gate.on).toBe(true);
    const m = { A: await made(app, ten.A), B: await made(app, ten.B) };
    const j = { A: await claimOf(m.A.action), B: await claimOf(m.B.action) };
    await revoke(k);
    const before = Date.now();
    for (const x of SIDES) expect(await run(s, j[x])).toBe("deferred");
    expect(s.gate.on).toBe(false);
    // One line, with the kid and the reason code only.
    expect(lines).toEqual([`receipt_signing_unavailable kid=${k.kid} reason=key_unusable`]);
    keyFree(lines, k);
    const after = Date.now();
    for (const x of SIDES) {
      const row = await jobRow(j[x].jobId);
      expect(row?.status).toBe("queued");
      expect(row?.run_after.getTime()).toBeGreaterThanOrEqual(before + 3_600_000 - 1000);
      expect(row?.run_after.getTime()).toBeLessThanOrEqual(after + 3_600_000 + 1000);
      for (const r of [await privateBody(app, m[x]), await publicBody(app, ten[x], m[x])]) {
        expect(r.signatures).toEqual([]);
        expect(r.unsigned_reason).toBe("not_signed_yet");
        expect(
          (await verifyReceiptSignatures(r, await savedJwks(k.iss), { expectedIssuer: k.iss }))
            .result,
        ).toBe("unsigned");
      }
    }
  });

  it("g: the public receipt serves signatures and unsigned_reason both or neither: both, for a signed and an unsigned action of each tenant, with an issuer; neither, on either receipt, without one", async () => {
    const k = newKey("https://api.wired-projection.example");
    await addKey(k);
    const app = appFor(k.iss);
    const bare = appFor();
    const ten = await tenants();
    const s = await signer(k, []);
    for (const x of SIDES) {
      const signed = await made(app, ten[x]);
      expect(await run(s, await claimOf(signed.action))).toBe("signed");
      // Its job is claimed and held, never run: the receipt is not signed yet.
      const unsigned = await made(app, ten[x]);
      await claimOf(unsigned.action);

      const pubSigned = await publicBody(app, ten[x], signed);
      expect([
        Object.hasOwn(pubSigned, "signatures"),
        Object.hasOwn(pubSigned, "unsigned_reason"),
      ]).toEqual([true, true]);
      expect(pubSigned.signatures).toHaveLength(1);
      expect(pubSigned.unsigned_reason).toBeNull();
      const pubUnsigned = await publicBody(app, ten[x], unsigned);
      expect(pubUnsigned.signatures).toEqual([]);
      expect(pubUnsigned.unsigned_reason).toBe("not_signed_yet");

      for (const m of [signed, unsigned]) {
        const r = await privateBody(bare, m);
        expect(r.action_id).toBe(m.action);
        expect([Object.hasOwn(r, "signatures"), Object.hasOwn(r, "unsigned_reason")]).toEqual([
          false,
          false,
        ]);
        const p = await publicBody(bare, ten[x], m);
        expect([Object.hasOwn(p, "signatures"), Object.hasOwn(p, "unsigned_reason")]).toEqual([
          false,
          false,
        ]);
      }
    }
  });

  it("h: after a revocation, a re-sign of content that moved stores nothing and logs receipt_drift; the moved content's own job signs version 2 with the new key; the verdict is valid at version 2 and reports the earlier revoked signature; the other tenant does not move", async () => {
    const iss = "https://api.wired-drift.example";
    const old = newKey(iss);
    await addKey(old);
    const app = appFor(iss);
    const ten = await tenants();
    const s1 = await signer(old, []);
    const m = { A: await made(app, ten.A), B: await made(app, ten.B) };
    for (const x of SIDES) expect(await run(s1, await claimOf(m[x].action))).toBe("signed");

    await revoke(old);
    // Every other key of the issuer is revoked, so a new one is active at once (ADR-018a §2.6).
    const next = newKey(iss);
    await addKey(next);
    const lines: string[] = [];
    const s2 = await signer(next, lines);
    expect(s2.gate.on).toBe(true);
    await pg.adminPool.query("select queue_receipt_resign()");
    // Only A's content moves (a second verification), which also queues A's own sign job.
    await verify(ten.A, m.A.action, new Date(T0.getTime() + 5000));

    const drift = await claimOf(m.A.action, "receipt_resign");
    expect(await run(s2, drift)).toBe("ended_drift");
    expect(drifts(lines)).toHaveLength(1);
    expect(drifts(lines)[0]).toContain(`action=${m.A.action}`);
    keyFree(lines, next);
    expect((await jobRow(drift.jobId))?.status).toBe("done");
    const afterDrift = await privateBody(app, m.A);
    expect(afterDrift.signatures).toHaveLength(1);
    expect(afterDrift.unsigned_reason).toBe("not_signed_yet");

    expect(await run(s2, await claimOf(m.A.action))).toBe("signed");
    // B's content did not move: its re-sign stores the same bytes with the new key, same version.
    expect(await run(s2, await claimOf(m.B.action, "receipt_resign"))).toBe("signed");

    const jwks = await savedJwks(iss);
    const a = await privateBody(app, m.A);
    expect(a.unsigned_reason).toBeNull();
    const va = await verifyReceiptSignatures(a, jwks, { expectedIssuer: iss });
    expect([va.result, va.receipt_version, va.kid, va.earlier_revoked]).toEqual([
      "valid",
      2,
      next.kid,
      true,
    ]);
    const b = await privateBody(app, m.B);
    const vb = await verifyReceiptSignatures(b, jwks, { expectedIssuer: iss });
    expect([vb.result, vb.receipt_version, vb.kid, vb.earlier_revoked]).toEqual([
      "valid",
      1,
      next.kid,
      false,
    ]);
    expect(drifts(lines)).toHaveLength(1);
    expect(drifts(lines)[0]).toContain(`action=${m.A.action}`);
    keyFree(lines, next);
  });
});
