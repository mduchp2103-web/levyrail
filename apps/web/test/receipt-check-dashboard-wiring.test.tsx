// The dashboard's private receipt (/actions/<id>/receipt) gets the same signature check as the
// public receipt (Root.tsx): `receiptSignatureCheck()`, read from `VITE_RECEIPT_ISSUER`.
// - Unset: no check. A receipt with signatures shows no line and the keys are never asked, so the
//   dashboard never says "signed" on its own (production until the issuer is set).
// - Set: the keys are read without a credential and the SDK verifier (ADR-018 §6) gives the line.
//   These receipts carry a signature that is not a real JWS, so the line is "does not check out",
//   never "signed".
// Two tenants (rule 16): org A and org B, each reading its own receipt.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { createApiClient } from "../src/api.js";
import { createFakeApi } from "../src/fake-api.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

const KEYS = "/.well-known/levyrail-receipt-keys.json";
const ISSUER = "https://api.levyrail.example";
const JWKS = { keys: [{ kty: "OKP", crv: "Ed25519", kid: "k-1", x: "AAAA" }] };
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const CASES = [
  { org: ORG_A, action: ACTION_A1, email: "a@a.example" },
  { org: ORG_B, action: ACTION_B1, email: "b@b.example" },
] as const;

/**
 * The API's answer for a signed receipt: the signed fields as signed, beside the private-only ones
 * (attempts, events, cost…). One level deep, as the receipt nests them under `execution` and
 * `verification`.
 */
function overlay(own: Record<string, unknown>, signed: Record<string, unknown>) {
  const out: Record<string, unknown> = { ...own };
  for (const [key, value] of Object.entries(signed)) {
    const mine = own[key];
    out[key] =
      typeof value === "object" &&
      value !== null &&
      !Array.isArray(value) &&
      typeof mine === "object" &&
      mine !== null &&
      !Array.isArray(mine)
        ? { ...mine, ...value }
        : value;
  }
  return out;
}

/** Signed in to `org`, its own receipt with one signature label; every keys read recorded. */
async function openReceipt(
  org: string,
  action: string,
  email: string,
  signed?: { receipt: Record<string, unknown>; keys: unknown },
) {
  const fake = createFakeApi(twoOrgs());
  fake.signInAs(org);
  const own = await fake.getActionReceipt(action);
  if (signed !== undefined) action = String(signed.receipt["action_id"]);
  const receipt =
    signed !== undefined
      ? overlay(own, signed.receipt)
      : {
          ...own,
          signatures: [
            { receipt_version: 1, kid: "k-1", jws: "h.p.s", signed_at: "2026-12-02T10:00:00Z" },
          ],
          unsigned_reason: null,
        };
  const session = {
    user: { id: `u-${org}`, display_name: "User", email },
    org: { id: org, name: `Org ${org.slice(-1)}` },
    expires_at: "2099-01-01T00:00:00Z",
    locked: false,
  };
  const keyReads: string[] = [];
  vi.stubGlobal("fetch", (url: RequestInfo | URL, init?: RequestInit) => {
    const key = url instanceof Request ? url.url : url.toString();
    if (key !== KEYS) return Promise.reject(new TypeError("network"));
    keyReads.push(init?.credentials ?? "default");
    return Promise.resolve(json(200, signed?.keys ?? JWKS));
  });
  const client = createApiClient(
    (url: RequestInfo | URL) => {
      const key = url instanceof Request ? url.url : url.toString();
      if (key.endsWith("/v1/session")) return Promise.resolve(json(200, session));
      if (key.endsWith(`/v1/actions/${action}/receipt`)) return Promise.resolve(json(200, receipt));
      return Promise.reject(new TypeError("network"));
    },
    () => "__Host-levyrail_csrf=csrf",
  );
  window.history.replaceState(null, "", `/actions/${action}/receipt`);
  render(<App client={client} humanCheck={() => Promise.reject(new Error("not used"))} />);
  await screen.findByRole("heading", { name: "Authorization" });
  return keyReads;
}

/**
 * C3's shared vectors (tests/contract/fixtures/signed-receipts, TEST keys only, signed for
 * https://api.levyrail.com). Case "valid" has the private receipt's shape: its fields go over the
 * org's own receipt, so the page shows exactly the signed content plus the private-only fields.
 */
const fixtures = (file: string): unknown =>
  JSON.parse(
    readFileSync(
      join(process.cwd(), "../../tests/contract/fixtures/signed-receipts", file),
      "utf8",
    ),
  );
const VALID = (
  fixtures("receipts.json") as {
    cases: readonly { name: string; receipt: Record<string, unknown> }[];
  }
).cases.find((c) => c.name === "valid")?.receipt;
const VECTOR_KEYS = (fixtures("jws.json") as { jwks: { main: unknown } }).jwks.main;

describe.each(CASES)(
  "the dashboard receipt's signature check (org $org)",
  ({ org, action, email }) => {
    it("without an issuer in the build: no line, and the keys are never asked", async () => {
      vi.stubEnv("VITE_RECEIPT_ISSUER", "");
      const reads = await openReceipt(org, action, email);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(reads).toEqual([]);
      expect(document.body.textContent).not.toMatch(/Signed by Levyrail|does not check out/i);
    });

    it("with the issuer set: the keys are read without a cookie and the verifier gives the line", async () => {
      vi.stubEnv("VITE_RECEIPT_ISSUER", ISSUER);
      const reads = await openReceipt(org, action, email);
      await waitFor(() => {
        expect(document.body.textContent).toMatch(/does not check out/i);
      });
      expect(reads).toEqual(["omit"]);
      expect(document.body.textContent).not.toMatch(/Signed by Levyrail/);
    });

    it('a correctly signed private receipt (C3\'s vector "valid") reads Signed by Levyrail', async () => {
      if (VALID === undefined) throw new Error('no vector "valid"');
      vi.stubEnv("VITE_RECEIPT_ISSUER", "https://api.levyrail.com");
      const reads = await openReceipt(org, action, email, { receipt: VALID, keys: VECTOR_KEYS });
      await waitFor(() => {
        expect(document.body.textContent).toMatch(/Signed by Levyrail/);
      });
      expect(reads).toEqual(["omit"]);
      expect(document.body.textContent).not.toMatch(/does not check out/i);
    });
  },
);
