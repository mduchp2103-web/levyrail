// ADR-018/018a. Production issuer spelling, disposable PostgreSQL and generated Ed25519 keys.
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { ActionReceiptV1, ReceiptKeysResponse } from "@levyrail/contracts/api";
import {
  claimJobs,
  createApiKey,
  issueExecutionToken,
  jobs,
  recordVerification,
  withOrg,
} from "@levyrail/db";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createApp } from "../../apps/api/src/index.js";
import { runReceiptSign } from "../../apps/worker/src/receipt-sign-job.js";
import { SigningGate, readSigningConfig } from "../../apps/worker/src/receipt-signing.js";
import { hex } from "../../packages/db/test/action-fixtures.js";
import { delegatedTenant, reportDelegated } from "../../packages/db/test/delegated-fixtures.js";
import { describePg, freshPostgres } from "../../packages/db/test/pg.js";
import { verifyReceipt } from "../../packages/sdk-ts/src/index.js";

const issuer = "https://api.levyrail.com";
const keysPath = "/.well-known/levyrail-receipt-keys.json";
const pepper = "production-receipt-test-pepper".repeat(2);
const dashboardOrigin = "https://app.levyrail.com";
const mismatches = [
  issuer + "/",
  "http://api.levyrail.com",
  "HTTPS://api.levyrail.com",
  "https://levyrail-api.onrender.com",
  issuer + "/v1",
  issuer + ":443",
];

const verifyPython = (jws: string, jwks: unknown): unknown =>
  JSON.parse(
    execFileSync(
      "python3",
      [
        "-c",
        [
          "import json, sys",
          "from levyrail import verify_receipt",
          "jws, jwks, issuer = json.load(sys.stdin)",
          "result = verify_receipt(jws, jwks, expected_issuer=issuer)",
          "print(json.dumps(dict(result=result.result, kid=result.kid)))",
        ].join("\n"),
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          PYTHONPATH: new URL("../../sdks/python/src", import.meta.url).pathname,
        },
        input: JSON.stringify([jws, jwks, issuer]),
      },
    ),
  );

function dashboardRewrite(path: string): URL {
  const loadInfraDependency = createRequire(new URL("../../infra/package.json", import.meta.url));
  const { parse } = loadInfraDependency("yaml") as { parse: (text: string) => unknown };
  const blueprint = parse(readFileSync(new URL("../../render.yaml", import.meta.url), "utf8")) as {
    services: {
      name: string;
      routes?: { type: string; source: string; destination: string }[];
    }[];
  };
  const routes = blueprint.services.find((service) => service.name === "levyrail-web")?.routes;
  const route = routes?.find((entry) => entry.source === path || entry.source === "/*");
  expect(route).toMatchObject({ type: "rewrite", source: path });
  if (route === undefined) throw new Error("Missing dashboard rewrite");
  return new URL(route.destination);
}

describePg("production receipt signing (local only)", () => {
  let pg: Awaited<ReturnType<typeof freshPostgres>> | undefined;
  beforeAll(async () => {
    pg = await freshPostgres();
  });
  afterAll(async () => {
    await pg?.close();
  });

  it("serves a worker-signed VERIFIED receipt and verifies it offline in both SDKs and the web check", async () => {
    if (pg === undefined) throw new Error("Missing local database fixture");
    const db = pg;
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const raw = Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url");
    const kid = "lr-202612-" + createHash("sha256").update(raw).digest("hex").slice(0, 8);
    const key = privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
    const lines: string[] = [];
    const log = (line: string) => {
      lines.push(line);
    };
    const gate = (value: string, signingKid = kid, signingKey = key) =>
      new SigningGate(
        readSigningConfig(
          {
            LEVYRAIL_RECEIPT_ISSUER: value,
            LEVYRAIL_RECEIPT_SIGNING_KEY: signingKey,
            LEVYRAIL_RECEIPT_SIGNING_KID: signingKid,
          },
          "production",
        ),
        log,
      );
    await db.adminPool.query("select add_receipt_signing_key($1, $2, $3)", [kid, raw, issuer]);
    for (const mismatch of mismatches) {
      await expect(gate(mismatch).refresh(db.worker, new Date()), mismatch).resolves.toBe(false);
      expect(lines.at(-1)).toMatch(/reason=(issuer_malformed|key_not_found)$/);
    }

    const tenantA = await delegatedTenant(db, "Signing A", 100_000_000n);
    const tenantB = await delegatedTenant(db, "Signing B", 100_000_000n);
    const reader = async (tenant: typeof tenantA) =>
      createApiKey(db.admin, tenant.org, ["actions:read", "receipts:read"], {
        pepper,
        userId: tenant.user,
      });
    const [readerA, readerB] = await Promise.all([reader(tenantA), reader(tenantB)]);
    const app = createApp({ db: db.app, apiKey: { pepper }, receiptIssuer: issuer });
    const agent = await createApiKey(db.admin, tenantA.org, ["actions:write"], {
      pepper,
      agentId: tenantA.agent,
    });
    const approver = await createApiKey(db.admin, tenantA.org, ["approvals:decide"], {
      pepper,
      userId: tenantA.user,
    });
    const post = (path: string, token: string, body: unknown, idempotencyKey: string) =>
      app.request(path, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          "Idempotency-Key": JSON.stringify(idempotencyKey),
        },
        body: JSON.stringify(body),
      });
    const checkUrl = "https://shop.example.com/orders/1234";
    const makeVerifiedAction = async (idempotencyKey: string) => {
      const proposal = await post(
        "/v1/actions",
        agent.key,
        {
          type: "http.request",
          payload: {
            method: "POST",
            url: "https://shop.example.com/orders",
            summary: "Create a synthetic order",
            verification: {
              check: "http_check",
              url: checkUrl,
              expect: { status: 200, body_contains: "1234" },
            },
          },
          estimate: { amount_micros: "1000", currency: "USD" },
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        },
        idempotencyKey,
      );
      expect(proposal.status).toBe(201);
      const { action_id: actionId, snapshot_hash: snapshotHash } = (await proposal.json()) as {
        action_id: string;
        snapshot_hash: string;
      };
      const approved = await post(
        `/v1/approvals/${actionId}/decision`,
        approver.key,
        {
          decision: "approve",
          snapshot_hash: snapshotHash,
        },
        idempotencyKey,
      );
      expect([200, 201]).toContain(approved.status);
      const tokenId = crypto.randomUUID();
      const tokenHash = hex(`token:${actionId}`);
      await withOrg(db.app, tenantA.org, (tx) =>
        issueExecutionToken(tx, {
          actionId,
          tokenId,
          apiKeyId: agent.id,
          kid: "k1",
          tokenHash,
          expiresAt: new Date(Math.floor(Date.now() / 1000) * 1000 + 300_000),
          idempotencyKey: `issue:${actionId}`,
        }),
      );
      await reportDelegated(
        db.app,
        { org: tenantA.org, key: agent.id, action: actionId, op: "", tokenId, tokenHash },
        "succeeded",
      );
      const now = new Date();
      await db.admin.insert(jobs).values({
        orgId: tenantA.org,
        kind: "verify",
        actionId,
        runAfter: now,
      });
      const [verification] = await claimJobs(db.worker, now, 600, 100, ["verify"]);
      if (verification === undefined) throw new Error("Missing verification job");
      await withOrg(db.worker, tenantA.org, (tx) =>
        recordVerification(
          tx,
          verification,
          [
            {
              check: "http_check",
              result: "pass",
              addressClass: "public",
              evidence: {
                fetched_at: now.toISOString(),
                url: checkUrl,
                final_url: checkUrl,
                redirects: [],
                http_status: 200,
                body_bytes: 10,
                body_sha256: hex("synthetic response"),
                expected: { status: 200, body_contains: true, body_sha256: false },
                checks: { status: true, body_contains: true, body_sha256: null },
                error: null,
              },
              checkedAt: now,
            },
          ],
          now,
        ),
      );

      return actionId;
    };
    const signAction = async (actionId: string, signingGate: SigningGate, now: Date) => {
      await expect(signingGate.refresh(db.worker, now)).resolves.toBe(true);
      const signing = (await claimJobs(db.worker, now, 600, 100, ["receipt_sign"])).find(
        (job) => job.actionId === actionId,
      );
      if (signing === undefined) throw new Error("Missing receipt signing job");
      await expect(
        runReceiptSign(db.worker, { gate: signingGate, log }, signing, () => now),
      ).resolves.toBe("signed");
    };
    const getReceipt = (actionId: string, token: string) =>
      app.request(`/v1/actions/${actionId}/receipt`, {
        headers: { Authorization: `Bearer ${token}` },
      });
    const actionId = await makeVerifiedAction("first-signing-key");
    await signAction(actionId, gate(issuer), new Date(Date.now() + 2000));
    const response = await getReceipt(actionId, readerA.key);
    expect(response.status).toBe(200);
    const receiptBytes = await response.text();
    const receipt = ActionReceiptV1.parse(JSON.parse(receiptBytes));
    const signature = receipt.signatures?.[0];
    expect(signature?.kid).toBe(kid);
    if (signature === undefined) throw new Error("Receipt does not include a signature");
    const otherTenant = await getReceipt(actionId, readerB.key);
    expect(otherTenant.status).toBe(404);

    const keys = await app.request(keysPath);
    expect(keys.status).toBe(200);
    expect(keys.headers.get("cache-control")).toBe("public, max-age=300");
    const jwksBytes = await keys.text();
    const jwks: unknown = JSON.parse(jwksBytes);
    expect(jwks).toMatchObject({ issuer, keys: [{ kid, status: "active" }] });
    expect(jwksBytes).not.toContain('"d"');
    const withoutIssuer = createApp({ db: db.app, apiKey: { pepper } });
    const unavailable = await withoutIssuer.request(keysPath);
    expect(unavailable.status).toBe(503);
    expect(unavailable.headers.get("cache-control")).toBe("no-store");
    const request = new URL(keysPath, dashboardOrigin);
    const upstream = dashboardRewrite(request.pathname);
    expect(upstream.href).toBe("https://levyrail-api.onrender.com" + keysPath);
    // Keep Render's routing decision, but pass the request directly to the local API.
    const rewritten = await app.request(upstream.href);
    expect(rewritten.status).toBe(200);
    expect(rewritten.headers.get("cache-control")).toBe("public, max-age=300");
    expect(Buffer.from(await rewritten.arrayBuffer())).toEqual(Buffer.from(jwksBytes, "utf8"));
    const rewrittenError = await withoutIssuer.request(upstream.href);
    expect(rewrittenError.status).toBe(503);
    expect(rewrittenError.headers.get("cache-control")).toBe("no-store");
    await expect(
      verifyReceipt(signature.jws, jwks, { expectedIssuer: issuer }),
    ).resolves.toMatchObject({
      result: "valid",
      kid,
      payload: { iss: issuer, verification: { status: "VERIFIED" } },
    });
    // The Node CI job installs no Python verifier dependencies before running this suite.
    // Enable this check in the local rehearsal with the SDK's verify extra installed.
    if (process.env.LEVYRAIL_TEST_PYTHON_RECEIPTS === "1") {
      expect(verifyPython(signature.jws, jwks)).toMatchObject({ result: "valid", kid });
    }
    for (const mismatch of mismatches) {
      await expect(
        verifyReceipt(signature.jws, jwks, { expectedIssuer: mismatch }),
      ).resolves.toMatchObject({
        result: "wrong_issuer",
      });
    }

    // Transform the web modules in Vite at runtime. The adversarial tsc project has no JSX
    // mode or Vite ambient types because its other tests run in Node.
    const receiptCheckModule = new URL("../../apps/web/src/receipt-check.ts", import.meta.url)
      .pathname;
    const receiptVerdictModule = new URL("../../apps/web/src/receipt-verdict.ts", import.meta.url)
      .pathname;
    const { receiptSignatureCheck } = (await import(receiptCheckModule)) as {
      receiptSignatureCheck: () =>
        | {
            expectedIssuer: string;
            verifier: (
              receipt: unknown,
              jwks: unknown,
              options: { expectedIssuer: string },
            ) => Promise<unknown>;
          }
        | undefined;
    };
    const { signatureLine } = (await import(receiptVerdictModule)) as {
      signatureLine: (
        verdict: unknown,
        receipt: unknown,
        issuer: string,
      ) => { readonly verdict?: unknown };
    };
    const noteModule = new URL("../../apps/web/src/SignatureNote.tsx", import.meta.url).pathname;
    const { SignatureNote } = (await import(noteModule)) as {
      SignatureNote: (props: { verdict: unknown }) => unknown;
    };
    const loadWebDependency = createRequire(
      new URL("../../apps/web/package.json", import.meta.url),
    );
    const { renderToStaticMarkup } = loadWebDependency("react-dom/server") as {
      renderToStaticMarkup: (node: unknown) => string;
    };
    const words = (line: { readonly verdict?: unknown }) =>
      renderToStaticMarkup(SignatureNote({ verdict: line.verdict }));
    try {
      vi.stubEnv("VITE_RECEIPT_ISSUER", issuer);
      const check = receiptSignatureCheck();
      if (check === undefined) throw new Error("Receipt UI verification disabled");
      const verdict = await check.verifier(receipt, jwks, { expectedIssuer: check.expectedIssuer });
      const signedLine = signatureLine(verdict, receipt, check.expectedIssuer);
      expect(signedLine).toMatchObject({
        verdict: { kind: "valid", kid },
      });
      expect(words(signedLine)).toContain("Signed by Levyrail");
      expect(words(signedLine)).toContain(kid);
      const changed = { ...receipt, verification: { ...receipt.verification, status: "FAILED" } };
      const tampered = await check.verifier(changed, jwks, { expectedIssuer: issuer });
      expect(tampered).toMatchObject({ verdict: "payload_mismatch" });
      const tamperedLine = signatureLine(tampered, changed, issuer);
      expect(words(tamperedLine)).toContain("This signature does not check out");
      expect(words(tamperedLine)).not.toContain("Signed by Levyrail");
      const mismatch = "https://levyrail-api.onrender.com";
      const wrong = await check.verifier(receipt, jwks, { expectedIssuer: mismatch });
      const wrongLine = signatureLine(wrong, receipt, mismatch);
      expect(wrongLine).toMatchObject({
        verdict: { kind: "does_not_check_out" },
      });
      expect(words(wrongLine)).toContain("This signature does not check out");
      const old = { ...receipt, signatures: [], unsigned_reason: "before_signing_started" };
      const unsigned = await check.verifier(old, jwks, { expectedIssuer: issuer });
      const oldLine = signatureLine(unsigned, old, issuer);
      expect(oldLine).toMatchObject({
        verdict: { kind: "unsigned", reason: "before_signing" },
      });
      expect(words(oldLine)).toContain("Not signed: issued before receipt signing started");
      vi.stubEnv("VITE_RECEIPT_ISSUER", undefined);
      expect(receiptSignatureCheck()).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }

    const replacement = generateKeyPairSync("ed25519");
    const replacementRaw = Buffer.from(
      replacement.publicKey.export({ format: "jwk" }).x ?? "",
      "base64url",
    );
    const replacementKid =
      "lr-202612-" + createHash("sha256").update(replacementRaw).digest("hex").slice(0, 8);
    const activatedAt = new Date(Date.now() + 26 * 3_600_000);
    await db.adminPool.query("select add_receipt_signing_key($1, $2, $3, $4)", [
      replacementKid,
      replacementRaw,
      issuer,
      activatedAt,
    ]);
    const replacementKey = replacement.privateKey
      .export({ format: "der", type: "pkcs8" })
      .toString("base64");
    const replacementGate = () => gate(issuer, replacementKid, replacementKey);
    await expect(replacementGate().refresh(db.worker, new Date())).resolves.toBe(false);
    expect(lines.at(-1)).toMatch(/reason=not_active$/);
    // The writer uses the database clock. Age the fixture as owner in one transaction
    // and restore the trigger before opening either runtime connection for signing.
    const owner = await db.adminPool.connect();
    try {
      await owner.query("begin");
      await owner.query(
        "alter table receipt_signing_keys disable trigger receipt_signing_keys_guard",
      );
      await owner.query(
        `update receipt_signing_keys
         set created_at = statement_timestamp() - interval '26 hours',
             activated_at = statement_timestamp() - interval '1 minute'
         where kid = $1`,
        [replacementKid],
      );
      await owner.query(
        "alter table receipt_signing_keys enable trigger receipt_signing_keys_guard",
      );
      await owner.query("commit");
    } catch (error) {
      await owner.query("rollback");
      throw error;
    } finally {
      owner.release();
    }
    await db.adminPool.query("select retire_receipt_signing_key($1)", [kid]);
    const afterRotation = await makeVerifiedAction("replacement-signing-key");
    await signAction(afterRotation, replacementGate(), new Date(Date.now() + 2000));
    const replacementReceipt = await getReceipt(afterRotation, readerA.key);
    expect(replacementReceipt.status).toBe(200);
    const replacementReceiptBytes = await replacementReceipt.text();
    const replacementJws = ActionReceiptV1.parse(JSON.parse(replacementReceiptBytes))
      .signatures?.[0]?.jws;
    if (replacementJws === undefined) throw new Error("Missing replacement signature");
    const retired = await app.request(keysPath);
    expect(retired.status).toBe(200);
    const retiredKeys: unknown = await retired.json();
    await expect(
      verifyReceipt(signature.jws, retiredKeys, { expectedIssuer: issuer }),
    ).resolves.toMatchObject({ result: "valid_key_retired", kid });
    await expect(
      verifyReceipt(replacementJws, retiredKeys, { expectedIssuer: issuer }),
    ).resolves.toMatchObject({ result: "valid", kid: replacementKid });
    if (process.env.LEVYRAIL_TEST_PYTHON_RECEIPTS === "1") {
      expect(verifyPython(replacementJws, retiredKeys)).toMatchObject({
        result: "valid",
        kid: replacementKid,
      });
      expect(verifyPython(signature.jws, retiredKeys)).toMatchObject({
        result: "valid_key_retired",
        kid,
      });
    }
    // The local API still answers 503 for revoked rows until it can publish untrusted_from.
    // Check an offline standards-shaped document separately from that current API behavior.
    const revocation = await db.adminPool.query<{ revoked_at: Date }>(
      "select revoked_at from revoke_receipt_signing_key($1, 'compromised')",
      [kid],
    );
    const revokedAt = revocation.rows[0]?.revoked_at.toISOString();
    if (revokedAt === undefined) throw new Error("Missing revocation timestamp");
    const revokedKeys = ReceiptKeysResponse.parse({
      issuer,
      keys: ReceiptKeysResponse.parse(retiredKeys).keys.map((entry) =>
        entry.kid === kid
          ? {
              ...entry,
              status: "revoked",
              revoked_at: revokedAt,
              untrusted_from: entry.activated_at,
            }
          : entry,
      ),
    });
    await expect(
      verifyReceipt(signature.jws, revokedKeys, { expectedIssuer: issuer }),
    ).resolves.toMatchObject({ result: "key_revoked", kid });
    if (process.env.LEVYRAIL_TEST_PYTHON_RECEIPTS === "1") {
      expect(verifyPython(signature.jws, revokedKeys)).toMatchObject({
        result: "key_revoked",
        kid,
      });
    }
    const revokedResponse = await app.request(keysPath);
    expect(revokedResponse.status).toBe(503);
    expect(revokedResponse.headers.get("cache-control")).toBe("no-store");

    const surfaces = [
      receiptBytes,
      jwksBytes,
      replacementReceiptBytes,
      await otherTenant.text(),
      await unavailable.text(),
      await revokedResponse.text(),
      ...lines,
    ].join("\n");
    expect(surfaces.includes(key)).toBe(false);
    expect(surfaces.includes(replacementKey)).toBe(false);
    expect(surfaces).not.toMatch(/MC4CAQ|postgres(?:ql)?:\/\//);
  });

  it.todo(
    "serves untrusted_from and verifies a revoked key after the JWKS route implements revocation",
  );
});
