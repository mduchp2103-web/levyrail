import { readFileSync } from "node:fs";
import { join } from "node:path";
import { verifyVerificationReceipt } from "@levyrail/sdk";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createApiClient } from "../src/api.js";
import {
  namedVerificationId,
  PUBLIC_VERIFICATION_SCHEMA,
  PublicVerificationPage,
  type VerificationCheck,
} from "../src/PublicVerification.js";

/**
 * `/rv/<id>` reads the route's contract, `PublicVerificationV1` (api-spec §6.6k): the JWS is in
 * `signature`, and the answer names its record. What the page shows comes only from the payload
 * the verifier accepted, never from the answer's own copy of it; a JWS of another record than the
 * one the answer names is a bad signature. Two public ids, two answers; C3's shared vectors (TEST
 * keys only) are checked by the real SDK verifier.
 */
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
const VALID = vectors.cases.find((c) => c.name === "valid: an active key")?.jws ?? "";
const KEYS = "/.well-known/levyrail-receipt-keys.json";
const check: VerificationCheck = {
  verify: verifyVerificationReceipt,
  expectedIssuer: "https://api.levyrail.com",
};
const OTHER_RECORD = "7d1c2b3a-4e5f-4a6b-8c7d-9e0f1a2b3c4d";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** The route's answer around `jws`, as the server copies it. */
const answer = (jws: string, over: Record<string, unknown> = {}) => ({
  schema: PUBLIC_VERIFICATION_SCHEMA,
  verification_id: namedVerificationId(jws),
  type: "notion.create_page",
  provider: "notion",
  verdict: "VERIFIED",
  since: "2026-12-24T12:00:00.000Z",
  checks: [{ check: "title", result: "pass", checked_at: "2026-12-24T12:00:03.120Z" }],
  tier: "lite",
  object_sha256: "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90",
  signature: { kid: "k", jws },
  published_at: "2026-12-25T10:00:00.000Z",
  ...over,
});

/** `o` without the key `k`. */
const without = (o: Record<string, unknown>, k: string) =>
  Object.fromEntries(Object.entries(o).filter(([key]) => key !== k));

function open(publicId: string, body: unknown) {
  const calls: string[] = [];
  const client = createApiClient(
    (url) => {
      const u = url instanceof Request ? url.url : url.toString();
      calls.push(u);
      if (u === `/public/verifications/${publicId}`) return Promise.resolve(json(200, body));
      if (u === KEYS) return Promise.resolve(json(200, vectors.jwks["main"]));
      return new Promise<Response>(() => undefined);
    },
    () => "",
  );
  render(<PublicVerificationPage client={client} publicId={publicId} check={check} />);
  return calls;
}

afterEach(() => {
  cleanup();
});

describe("/rv reads PublicVerificationV1", () => {
  it("the contract's answer is shown from the signed payload, never from the answer's copy", async () => {
    open(
      "pub_a",
      answer(VALID, {
        type: "slack.post_message",
        provider: "slack",
        checks: [{ check: "copied_check", result: "fail", checked_at: "2026-12-24T12:00:03.120Z" }],
      }),
    );
    expect((await screen.findByText("Verified")).className).toContain("lr-badge--success");
    expect(screen.getByText("notion.create_page").tagName).toBe("CODE");
    const text = document.body.textContent;
    expect(text).not.toContain("slack");
    expect(text).not.toContain("copied_check");
    expect(text).not.toContain("a1b2c3d4e5f6");
    expect(screen.getByRole("group", { name: "Signature" }).textContent).toBe(
      "Signed by Levyrail.",
    );
  });

  it("an answer naming another record than its JWS: one line, no field, and the keys are never asked", async () => {
    const calls = open("pub_b", answer(VALID, { verification_id: OTHER_RECORD }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(
      "This verification's signature does not check out, so nothing of it is shown.",
    );
    expect(screen.queryByText("notion.create_page")).toBeNull();
    expect(screen.queryByText("Verified")).toBeNull();
    expect(calls).not.toContain(KEYS);
  });

  it.each([
    ["the old three-key answer", { schema: PUBLIC_VERIFICATION_SCHEMA, kid: "k", jws: VALID }],
    ["a verdict other than VERIFIED", answer(VALID, { verdict: "MISMATCH" })],
    ["a record id that is not a uuid", answer(VALID, { verification_id: "pub_a" })],
    ["a signature with a third key", answer(VALID, { signature: { kid: "k", jws: VALID, x: 1 } })],
    ["a signature that is not an object", answer(VALID, { signature: VALID })],
    ["no published_at", without(answer(VALID), "published_at")],
  ])("%s is not shown", async (_c, body) => {
    const calls = open("pub_a", body);
    await screen.findByText("Could not load this verification.");
    expect(screen.queryByText("notion.create_page")).toBeNull();
    expect(calls).not.toContain(KEYS);
  });
});
