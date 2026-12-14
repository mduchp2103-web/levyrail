import { describe, it } from "vitest";

// ADR-018 #1317 and ADR-018a #1316.
// Turn on the HTTP cases once the signature fields and JWKS operation are implemented.
describe("signed receipt bytes and verifier (#1317)", () => {
  it.todo("#1317 reports invalid_signature when one byte of the payload or signature changes");
  it.todo("#1317 rejects a changed protected header without returning a trusted payload");
  it.todo("#1317 canonicalizes object key order and insignificant whitespace before signing");
  it.todo("#1317 rejects non-canonical payload bytes even when their JSON content is equivalent");
  it.todo(
    "#1317 rejects duplicate JSON members, unexpected protected header fields and malformed encoding",
  );
  it.todo("#1317 returns unknown_kid for a missing key or an unsupported public key shape");
  it.todo("#1317 reports key_revoked and distinguishes a still-valid signature from a retired key");
  it.todo("#1317 accepts exactly EdDSA with an Ed25519 public key");
  it.todo("#1317 rejects none and HS256 as malformed for an Ed25519 receipt");
  it.todo("#1317 treats an unrecognized JWKS key status as revoked");
  it.todo("#1317 checks the expected issuer against both the payload and the saved JWKS");
  it.todo("#1317 compares the shown receipt with the signed payload and detects swapped labels");
  it.todo(
    "#1317 limits the verdict to the newest receipt version and rejects conflicting valid payloads",
  );
  it.todo("#1317 returns unsigned for an empty signatures array and displays a neutral label");
  it.todo("#1317 returns a trusted payload only for valid or valid_key_retired");
  it.todo("#1317 preserves an older revoked verdict while the newest version decides");
  it.todo("#1317 accepts a public receipt showing a permitted subset of checks");
  it.todo("#1317 rejects unsupported payload fields, schemas and invalid target shapes");
  it.todo("#1317 rejects non-ASCII payloads and integers outside the receipt version contract");
  it.todo("#1317 rejects timestamps outside millisecond UTC and checks in the wrong order");
  it.todo("#1317 TS and Python return the same verdicts for the same shared vectors offline");
  it.todo("#1317 a correctly signed UNKNOWN receipt stays UNKNOWN in verifier and UI");
  it.todo("#1317 Signed by Levyrail is separate from the independent VERIFIED status");
});

describe("signed receipt scope and signing authority (#1316, #1317)", () => {
  it.todo(
    "#1317 independently checks the public response and signed payload against their allowlists",
  );
  it.todo(
    "#1317 keeps other-tenant data, email, tenant ids, provider ids, credentials and agent inputs out",
  );
  it.todo(
    "#1317 signs only closed execution states (SUCCEEDED, FAILED, UNKNOWN)",
  );
  it.todo("#1317 never signs sandbox or erased-tenant actions");
  it.todo("#1317 org B cannot see org A signatures on a private receipt");
  it.todo("#1317 a public receipt lists only its action signatures and unpublished ids give 404");
  it.todo(
    "#1317 a closed UNKNOWN can be signed while a later independent result creates a new version",
  );
  it.todo(
    "#1316 only the worker role executes the signing functions and no runtime role inserts directly",
  );
  it.todo("#1316 ties signing to the live job claim and rejects a different org or action");
  it.todo(
    "#1316 verifies the generated signature using the published public key before recording it",
  );
  it.todo("#1316 refuses a payload that disagrees with the current database projection");
  it.todo("#1316 refuses to record a signature from a key revoked between signing and writing");
  it.todo(
    "#1316 re-signs only the latest version when all its signing keys are revoked",
  );
  it.todo("#1316 re-signs from database data and sends changed hashes to manual review");
  it.todo("#1316 reads recorded signatures before retrying an ambiguous write result");
  it.todo("#1316 leaves signing jobs unclaimed while signing is unavailable");
  it.todo("#1316 sends payloads over 16 KiB to manual review");
  it.todo("#1316 preserves earlier signatures and records an identical retry only once");
  it.todo(
    "#1316 keeps private signing material out of logs, errors, crash output, readiness and responses",
  );
  it.todo("#1316 publishes only public JWKS members for the deployment issuer");
  it.todo("#1317 serves JWKS without credentials and with a 300-second public cache policy");
  it.todo("#1317 lists future active keys and retains retired and revoked keys");
});
