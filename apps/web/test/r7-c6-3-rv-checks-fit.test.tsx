import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createApiClient } from "../src/api.js";
import { verifyVerificationReceipt } from "@levyrail/sdk";
import {
  namedVerificationId,
  PUBLIC_VERIFICATION_SCHEMA,
  PublicVerificationPage,
} from "../src/PublicVerification.js";

/**
 * Round 7, R7-C6-3 (C6; C12 8162460237): on `/rv` at 390 px a check's name broke as `page_` /
 * `found`, and at 320 and 360 px the "Checked at" time could not wrap, so the table ran past the
 * screen (333 px in a 290 px box). The time's date and hour are now each kept whole, so it wraps
 * after its comma; from 360 px a name stays whole, and below it breaks only after an underscore.
 * Measured on the page in Chromium in the PR. Two public ids over C3's TEST vector.
 */
afterEach(cleanup);

const vectors = JSON.parse(
  readFileSync(
    join(__dirname, "../../../tests/contract/fixtures/verification-receipts/jws.json"),
    "utf8",
  ),
) as { cases: { name: string; jws: string }[]; jwks: Record<string, unknown> };
const JWS = vectors.cases.find((c) => c.name === "valid: an active key")?.jws ?? "";

function open(id: string) {
  const body = {
    schema: PUBLIC_VERIFICATION_SCHEMA,
    verification_id: namedVerificationId(JWS),
    type: "notion.create_page",
    provider: "notion",
    verdict: "VERIFIED",
    since: "2026-12-24T12:00:00.000Z",
    checks: [],
    tier: "lite",
    object_sha256: "a".repeat(64),
    signature: { kid: "k", jws: JWS },
    published_at: "2026-12-25T10:00:00.000Z",
  };
  const answers: Record<string, unknown> = {
    [`/public/verifications/${id}`]: body,
    "/.well-known/levyrail-receipt-keys.json": vectors.jwks["main"],
  };
  const client = createApiClient(
    (url) => {
      const u = url instanceof Request ? url.url : url.toString();
      return u in answers
        ? Promise.resolve(
            new Response(JSON.stringify(answers[u]), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            }),
          )
        : new Promise<Response>(() => undefined);
    },
    () => "",
  );
  render(
    <PublicVerificationPage
      client={client}
      publicId={id}
      check={{ verify: verifyVerificationReceipt, expectedIssuer: "https://api.levyrail.com" }}
    />,
  );
}

const css = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "..", "src", "public-receipt.css"),
  "utf8",
);
const rule = (sel: string) => {
  const at = css.indexOf(`\n${sel} {`);
  return at < 0 ? "" : css.slice(at, css.indexOf("}", at));
};

describe("R7-C6-3: the /rv checks fit a phone", () => {
  it.each(["pub_a", "pub_b"])("%s: each time is its date and its hour, each whole", async (id) => {
    open(id);
    await screen.findByRole("table");
    const times = [...document.querySelectorAll("tbody td:last-child")];
    expect(times.length).toBeGreaterThan(0);
    for (const td of times) {
      const parts = [...td.querySelectorAll(":scope > span.checked-at-part")].map(
        (p) => p.textContent,
      );
      expect(parts).toEqual(["24 Dec 2026,", "12:00 UTC"]);
      expect(td.textContent).toBe("24 Dec 2026, 12:00 UTC");
    }
  });

  it("the time cell may wrap, only between its two whole parts", () => {
    expect(rule(".public-verification-checks td:last-child")).not.toContain("nowrap");
    expect(css).toMatch(/\.checked-at-part \{\s*white-space: nowrap;/);
  });

  it("from 360 px a name stays whole; below, it breaks only at its underscores", () => {
    const media = css.slice(css.indexOf("@media (min-width: 360px)"));
    expect(media).toMatch(
      /^@media \(min-width: 360px\) \{\s*\.public-verification-checks code \{\s*white-space: nowrap;/,
    );
    expect(media).toMatch(/\.public-verification-checks code wbr \{\s*display: none;/);
  });
});
