import { describe, expect, it } from "vitest";
import {
  PublicVerificationV1,
  VerificationPublicationRequest,
  VerificationPublicationResponse,
} from "../src/api/verification-publication.js";

// ADR-032 §3.6a: the allowlist is closed at every level, VERIFIED only.
const ID = "0a1b2c3d-0000-4000-8000-000000000001";
const PUBLIC_ID = "abcdefghijklmnopqrstuA";
const body = () => ({
  schema: "levyrail.public_verification.v1",
  verification_id: ID,
  type: "wordpress.update_post",
  provider: "wordpress",
  verdict: "VERIFIED",
  since: "2026-12-23T09:00:00.000Z",
  checks: [{ check: "rest_readback", result: "pass", checked_at: "2026-12-23T09:00:01.000Z" }],
  tier: "lite",
  object_sha256: "a".repeat(64),
  signature: { kid: "k1", jws: "aaa.bbb.ccc" },
  published_at: "2026-12-23T10:00:00.000Z",
});

describe("PublicVerificationV1 (ADR-032 §3.6a)", () => {
  it("accepts a full public body", () => {
    expect(PublicVerificationV1.safeParse(body()).success).toBe(true);
  });

  const extras = [
    "external",
    "expected",
    "object_id",
    "account",
    "anchors",
    "confirmations",
    "expected_sha256",
  ];
  it.each(extras)("refuses %s at the top", (k) => {
    expect(PublicVerificationV1.safeParse({ ...body(), [k]: null }).success).toBe(false);
  });
  it.each(extras)("refuses %s inside signature", (k) => {
    const b = body();
    expect(
      PublicVerificationV1.safeParse({ ...b, signature: { ...b.signature, [k]: null } }).success,
    ).toBe(false);
  });
  it.each(extras)("refuses %s inside a check", (k) => {
    const b = body();
    const checks = [{ ...b.checks[0], [k]: null }];
    expect(PublicVerificationV1.safeParse({ ...b, checks }).success).toBe(false);
  });

  it.each(["MISMATCH", "NOT_FOUND", "PENDING", "UNVERIFIABLE"])("refuses the verdict %s", (v) => {
    expect(PublicVerificationV1.safeParse({ ...body(), verdict: v }).success).toBe(false);
  });

  it("takes as many checks as were signed (no cap of its own)", () => {
    const checks = Array.from({ length: 80 }, () => body().checks[0]);
    expect(PublicVerificationV1.safeParse({ ...body(), checks }).success).toBe(true);
  });

  it("refuses an empty list of checks and another schema", () => {
    expect(PublicVerificationV1.safeParse({ ...body(), checks: [] }).success).toBe(false);
    expect(
      PublicVerificationV1.safeParse({ ...body(), schema: "levyrail.public_receipt.v1" }).success,
    ).toBe(false);
  });
});

describe("VerificationPublicationResponse", () => {
  const ok = { verification_id: ID, occurred_at: "2026-12-23T10:00:00.000Z" };
  it("has a public id exactly while public", () => {
    expect(
      VerificationPublicationResponse.safeParse({ ...ok, public: true, public_id: PUBLIC_ID })
        .success,
    ).toBe(true);
    expect(
      VerificationPublicationResponse.safeParse({ ...ok, public: false, public_id: null }).success,
    ).toBe(true);
    expect(
      VerificationPublicationResponse.safeParse({ ...ok, public: true, public_id: null }).success,
    ).toBe(false);
    expect(
      VerificationPublicationResponse.safeParse({ ...ok, public: false, public_id: PUBLIC_ID })
        .success,
    ).toBe(false);
  });
  it("refuses a public id of another form", () => {
    expect(
      VerificationPublicationResponse.safeParse({ ...ok, public: true, public_id: "abc" }).success,
    ).toBe(false);
  });
});

describe("VerificationPublicationRequest", () => {
  it("is { public } and closed", () => {
    expect(VerificationPublicationRequest.safeParse({ public: true }).success).toBe(true);
    expect(VerificationPublicationRequest.safeParse({ public: true, org_id: ID }).success).toBe(
      false,
    );
    expect(VerificationPublicationRequest.safeParse({ public: "true" }).success).toBe(false);
    expect(VerificationPublicationRequest.safeParse({}).success).toBe(false);
  });
});
