import type { ReceiptSigningKeyRow } from "@levyrail/db";

/** One key as `/.well-known/levyrail-receipt-keys.json` and a pack's `jwks.json` list it (ADR-018 §5). */
export const publicKeyJwk = (k: ReceiptSigningKeyRow) => ({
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
  // The contract requires `untrusted_from` on a revoked key (ADR-023 §4.3) and the column comes
  // with its own migration (#1401): until then no revoked key can be listed (see the route).
  untrusted_from: null,
});
