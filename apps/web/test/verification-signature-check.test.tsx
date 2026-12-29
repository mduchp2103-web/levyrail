import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createApiClient } from "../src/api.js";
import { createVerificationSignatureApi } from "../src/verification-check.js";
import { VerificationPage } from "../src/VerificationPage.js";
import { readVerification, type VerificationApi } from "../src/verification.js";

/**
 * The owner's page checks a verification's signature in the browser (ADR-032 §3.6), against
 * C3's shared vectors (TEST keys only) with the real SDK verifier. Two orgs: org B's page given
 * org A's signature is `bad`, because the owner's page binds the JWS to the id it asked for.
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

describe("the owner's page checks the signature in the browser", () => {
  it("org A, its own signature: checks out, beside 'Signed, key …'", async () => {
    open(ORG_A, vector("valid: an active key"));
    await screen.findByText("The signature checks out in this browser.");
    expect(document.querySelector("dl")?.textContent).toContain("Signed, key lr-202612-1a61e8bc");
    expect(line()?.querySelector("svg")).toBeNull();
    expect(line()?.getAttribute("data-tone")).toBeNull();
  });

  it("a retired key says so", async () => {
    open(ORG_A, vector("a retired key"));
    await screen.findByText(
      "The signature checks out in this browser, with a key that has since been retired.",
    );
  });

  it("org B's page given org A's signature: does not check out (the id binds it)", async () => {
    open(ORG_B, vector("valid: an active key"));
    await screen.findByText("This signature does not check out.");
    expect(line()?.getAttribute("data-tone")).toBe("warning");
  });

  it("a revoked key: no longer trusted, with the key set's day, as a warning", async () => {
    open(ORG_A, vector("a revoked key"));
    const text = await screen.findByText(/^Signature no longer trusted: Levyrail revoked this key/);
    expect(text.textContent.trim()).toBe(
      "Signature no longer trusted: Levyrail revoked this key on 2026-12-20.",
    );
    expect(line()?.getAttribute("data-tone")).toBe("warning");
  });

  it("C13: page X given an answer whose id and JWS are both Y's: does not check out", async () => {
    // An API answer the reader did not bind to the asked id (a reader check removed one day):
    // the signature check still expects the route's own id.
    const answer = await record(ORG_A, vector("valid: an active key")).getVerification(ORG_A);
    render(
      <VerificationPage
        api={{ getVerification: () => Promise.resolve(answer) }}
        id={ORG_B}
        signWaits={[]}
        signatureCheck={createVerificationSignatureApi(keysClient(keys), ISSUER)}
      />,
    );
    await screen.findByText("This signature does not check out.");
  });

  it.each<[string, string, Record<string, unknown>]>([
    // The answer says VERIFIED; the signed payload of the same record says MISMATCH.
    ["the verdict", "valid: MISMATCH with its code and failed", {}],
    ["the type", "valid: an active key", { type: "notion.update_page" }],
    ["since", "valid: an active key", { since: "2026-12-23T12:00:00.000Z" }],
  ])(
    "C7 S1: a good signature whose payload differs in %s: never 'checks out', a warning",
    async (_c, name, change) => {
      const calls: string[] = [];
      render(
        <VerificationPage
          api={record(ORG_A, vector(name), change)}
          id={ORG_A}
          signWaits={[]}
          signatureCheck={createVerificationSignatureApi(keysClient(keys, calls), ISSUER)}
        />,
      );
      await screen.findByText(
        "The signature checks out, but it is not for what this page shows. Treat this page as not signed.",
      );
      expect(screen.queryByText(/checks out in this browser/)).toBeNull();
      expect(line()?.getAttribute("data-tone")).toBe("warning");
      // C12 S3: the warning is not by colour alone.
      expect(line()?.querySelector("svg")).not.toBeNull();
    },
  );

  it("C7 nit: could not be checked, then Try again checks again", async () => {
    let n = 0;
    open(ORG_A, vector("valid: an active key"), () =>
      ++n === 1 ? new Response("", { status: 503 }) : keys(),
    );
    await screen.findByText("The signature could not be checked right now.");
    const again = screen.getByRole("button", { name: "Try again" });
    expect(again.className).toContain("lr-btn"); // C12 S1: the token Button
    expect(again.querySelector("svg")).not.toBeNull(); // with refresh-cw (C12 8052419921)
    again.click();
    await screen.findByText("The signature checks out in this browser.");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it.each(["one byte of the payload changed (the verdict)"])(
    "%s: does not check out",
    async (name) => {
      open(ORG_A, vector(name));
      await screen.findByText("This signature does not check out.");
    },
  );

  it("keys not served: could not be checked, nothing claimed", async () => {
    open(ORG_A, vector("valid: an active key"), () => new Response("", { status: 503 }));
    await screen.findByText("The signature could not be checked right now.");
  });

  it.each([null, "", "http://api.levyrail.com", "https://api.levyrail.com/"])(
    "issuer %j: no check, no line, the keys never asked",
    async (issuer) => {
      const calls = open(ORG_A, vector("valid: an active key"), keys, issuer);
      await screen.findByText(/Signed, key/);
      expect(line()).toBeNull();
      expect(calls).not.toContain(KEYS);
    },
  );
});
