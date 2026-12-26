import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createApiClient } from "../src/api.js";
import { createVerificationSignatureApi } from "../src/verification-check.js";
import { VerificationPage } from "../src/VerificationPage.js";
import { readVerification, type VerificationApi } from "../src/verification.js";

/**
 * Audit F16-20: `/v/<id>` said "Signed, key …" beside its own "This signature does not check
 * out". A signature whose check failed reads "Signature recorded, key …"; "Signed" stays for a
 * signature that checks out, is being checked, or could not be checked yet. C3's shared vectors
 * (TEST keys only) with the real SDK verifier. Two orgs: org B's page given org A's signature
 * is `bad`.
 */
afterEach(cleanup);

interface Vector {
  readonly name: string;
  readonly jws: string;
}
const vectors = JSON.parse(
  readFileSync(
    join(__dirname, "../../../tests/contract/fixtures/verification-receipts/jws.json"),
    "utf8",
  ),
) as { cases: Vector[]; jwks: Record<string, unknown> };
const vector = (name: string) => {
  const v = vectors.cases.find((c) => c.name === name);
  if (!v) throw new Error(`no vector ${name}`);
  return v.jws;
};
const ORG_A = "0b6f3f0e-6a0e-4c3e-9a51-6b1d2f6e1b01"; // the id the vectors sign
const ORG_B = "01940000-0000-7000-8000-0000000000b1";
const ISSUER = "https://api.levyrail.com";
const KEYS = "/.well-known/levyrail-receipt-keys.json";

function keysClient(answer: () => Response, calls: string[] = []) {
  return createApiClient(
    (url) => {
      const u = url instanceof Request ? url.url : url.toString();
      calls.push(u);
      return u === KEYS ? Promise.resolve(answer()) : new Promise<Response>(() => undefined);
    },
    () => "",
  );
}
const keys = () =>
  new Response(JSON.stringify(vectors.jwks["main"]), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });

const record = (
  id: string,
  jws: string,
  change: Record<string, unknown> = {},
): VerificationApi => ({
  getVerification: () =>
    Promise.resolve(
      readVerification(
        {
          verification_id: id,
          state: "done",
          type: "notion.create_page",
          provider: "notion",
          account: null,
          object_id: "1f2e3d4c5b6a",
          since: "2026-12-24T12:00:00.000Z",
          since_by: "caller",
          tier: "lite",
          verdict: "VERIFIED",
          code: null,
          failed: null,
          counts: {},
          matched_by: "reported",
          duplicate_of: null,
          rechecks_of: null,
          external: null,
          cost: { state: "known", amount_micros: "0" },
          signature: { kid: "lr-202612-1a61e8bc", jws },
          created_at: "2026-12-24T11:59:00.000Z",
          decided_at: "2026-12-24T12:00:03.000Z",
          ...change,
        },
        id,
      ),
    ),
});

function open(id: string, jws: string, answer: () => Response = keys, issuer: unknown = ISSUER) {
  const calls: string[] = [];
  render(
    <VerificationPage
      api={record(id, jws)}
      id={id}
      signWaits={[]}
      signatureCheck={createVerificationSignatureApi(keysClient(answer, calls), issuer)}
    />,
  );
  return calls;
}
const line = () => document.querySelector(".verification-signature-check");

const facts = () => document.querySelector(".verification-facts")?.textContent ?? "";
const KID = "lr-202612-1a61e8bc";

describe("F16-20: the signature's words follow the browser's check", () => {
  it("org A, its own signature: checks out, and reads 'Signed, key …'", async () => {
    open(ORG_A, vector("valid: an active key"));
    await screen.findByText("The signature checks out in this browser.");
    expect(facts()).toContain(`Signed, key ${KID}`);
    expect(facts()).not.toContain("Signature recorded");
  });

  it("org B given org A's signature: does not check out, and never reads 'Signed'", async () => {
    open(ORG_B, vector("valid: an active key"));
    await screen.findByText("This signature does not check out.");
    await waitFor(() => {
      expect(facts()).toContain(`Signature recorded, key ${KID}`);
    });
    expect(facts()).not.toMatch(/Signed, key/);
  });

  it.each(["one byte of the payload changed (the verdict)", "a revoked key"])(
    "org A, %s: a warning, and never reads 'Signed'",
    async (name) => {
      open(ORG_A, vector(name));
      await waitFor(() => {
        expect(
          document.querySelector(".verification-signature-check[data-tone='warning']"),
        ).not.toBeNull();
      });
      await waitFor(() => {
        expect(facts()).toContain(`Signature recorded, key ${KID}`);
      });
      expect(facts()).not.toMatch(/Signed, key/);
    },
  );

  it("could not be checked: nothing is claimed either way, 'Signed' stays", async () => {
    open(ORG_A, vector("valid: an active key"), () => new Response("", { status: 503 }));
    await screen.findByText("The signature could not be checked right now.");
    expect(facts()).toContain(`Signed, key ${KID}`);
  });
});
