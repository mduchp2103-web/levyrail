// `GET /.well-known/levyrail-receipt-keys.json` (docs/api-spec-v1.md §6.6d, ADR-018 §5): the
// public keys that sign receipts, as a JWKS. No credential: no header or cookie is read, so a
// verifier needs nothing from us but this address. Public keys only: the table holds no private
// key, and the reader returns none. Retired and revoked keys stay listed for ever, so an old
// receipt still verifies. The answer is cacheable for five minutes, never `no-store`.
import { problem } from "@levyrail/contracts";
import { ReceiptKeysResponse } from "@levyrail/contracts/api";
import { listReceiptSigningKeys, type ReceiptSigningKeyRow } from "@levyrail/db";
import type { Hono } from "hono";
import type { Env } from "../auth.js";
import type { ApiDeps } from "../deps.js";
import { sendProblem } from "../problems.js";

const PUBLIC_CACHE = { "Cache-Control": "public, max-age=300" } as const;
const NO_STORE = { "Cache-Control": "no-store" } as const;

const jwk = (k: ReceiptSigningKeyRow) => ({
  kty: "OKP" as const,
  crv: k.crv,
  alg: k.alg,
  use: "sig" as const,
  kid: k.kid,
  // The raw 32 bytes, base64url without padding (43 characters).
  x: Buffer.from(k.publicKey).toString("base64url"),
  status: k.status,
  created_at: k.createdAt.toISOString(),
  activated_at: k.activatedAt.toISOString(),
  retired_at: k.retiredAt?.toISOString() ?? null,
  revoked_at: k.revokedAt?.toISOString() ?? null,
  // Until the column of ADR-023 §4.3 exists: the earliest time the private key may have been in
  // other hands is taken as its creation, the safest value (ADR-023 §6 backfills revoked keys
  // the same way). Never null on a revoked key, and null on every other.
  untrusted_from: k.revokedAt === null ? null : k.createdAt.toISOString(),
});

export function registerReceiptKeysRoute(app: Hono<Env>, deps: ApiDeps): void {
  app.get("/.well-known/levyrail-receipt-keys.json", async (c) => {
    // No issuer configured: no key can be named as this deployment's. Nothing is guessed.
    const issuer = deps.receiptIssuer;
    if (issuer === undefined) {
      deps.logger?.error("receipt keys: LEVYRAIL_RECEIPT_ISSUER is not configured");
      return sendProblem(problem("service_unavailable"), NO_STORE);
    }
    try {
      const rows = await listReceiptSigningKeys(deps.db, issuer);
      const body = ReceiptKeysResponse.safeParse({ issuer, keys: rows.map(jwk) });
      // A key that does not meet the contract is a defect to see, never a wrong body to serve.
      if (!body.success) {
        deps.logger?.error("receipt keys: the stored keys do not meet the contract");
        return sendProblem(problem("internal"), NO_STORE);
      }
      return c.json(body.data, 200, PUBLIC_CACHE);
    } catch {
      deps.logger?.error("receipt keys: the read failed");
      return sendProblem(problem("internal"), NO_STORE);
    }
  });
}
