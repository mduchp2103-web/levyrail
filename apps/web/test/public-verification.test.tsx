import { readFileSync } from "node:fs";
import { join } from "node:path";
import { verifyVerificationReceipt } from "@levyrail/sdk";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApiClient } from "../src/api.js";
import {
  namedVerificationId,
  PUBLIC_VERIFICATION_SCHEMA,
  PUBLIC_VERIFICATION_TITLE,
  PublicVerificationPage,
  type VerificationCheck,
} from "../src/PublicVerification.js";
import { Root } from "../src/Root.js";

/**
 * The public page of a verify-only receipt (ADR-032 §9 point 5, draft). C3's shared vectors
 * (tests/contract/fixtures/verification-receipts, TEST keys only) are checked by the real SDK
 * verifier. Two public ids answer two different receipts; nothing of a payload the verifier did
 * not accept is shown, and the page never names the record it matches (C13, 8048459901).
 */
interface Vector {
  readonly name: string;
  readonly jws: string;
  readonly jwks: string;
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
const JWKS = vectors.jwks["main"];
const ISSUER = "https://api.levyrail.com";
const KEYS = "/.well-known/levyrail-receipt-keys.json";
const check: VerificationCheck = { verify: verifyVerificationReceipt, expectedIssuer: ISSUER };

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  window.history.replaceState(null, "", "/");
  document.title = "Levyrail";
});

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
/**
 * The route's answer, `PublicVerificationV1` (api-spec §6.6k), around a JWS: the record id is the
 * one the JWS names (a fixed one when it names none), the other fields are the server's copy and
 * are never what the page shows.
 */
const answer = (jws: string) => ({
  schema: PUBLIC_VERIFICATION_SCHEMA,
  verification_id: namedVerificationId(jws) ?? "0b6f3f0e-6a0e-4c3e-9a51-6b1d2f6e1b01",
  type: "notion.create_page",
  provider: "notion",
  verdict: "VERIFIED",
  since: "2026-12-24T12:00:00.000Z",
  checks: [{ check: "title", result: "pass", checked_at: "2026-12-24T12:00:03.120Z" }],
  tier: "lite",
  object_sha256: "5e3f9f6f0c1d2b3a4958677685a4b3c2d1e0f9e8d7c6b5a4938271605f4e3d2c",
  signature: { kid: "k", jws },
  published_at: "2026-12-25T10:00:00.000Z",
});

function client(answers: Record<string, () => Response>, calls: string[] = []) {
  return createApiClient(
    (url) => {
      const u = url instanceof Request ? url.url : url.toString();
      calls.push(u);
      const a = answers[u];
      return a ? Promise.resolve(a()) : new Promise<Response>(() => undefined);
    },
    () => "",
  );
}

function open(
  answers: Record<string, () => Response>,
  opts: { check?: VerificationCheck | undefined; copy?: (t: string) => Promise<void> } = { check },
) {
  const calls: string[] = [];
  render(
    <PublicVerificationPage
      client={client(answers, calls)}
      publicId="pub_a"
      check={opts.check}
      {...(opts.copy ? { copy: opts.copy } : {})}
    />,
  );
  return calls;
}
const at = (jws: string) => ({
  "/public/verifications/pub_a": () => json(200, answer(jws)),
  [KEYS]: () => json(200, JWKS),
});
const HASHES = [
  "5e3f9f6f0c1d2b3a4958677685a4b3c2d1e0f9e8d7c6b5a4938271605f4e3d2c",
  "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90",
  "0b6f3f0e-6a0e-4c3e-9a51-6b1d2f6e1b01",
];

describe("public verification: a signed receipt", () => {
  it("valid: the verdict, the fields, 'Signed by Levyrail', and no hash or record id", async () => {
    open(at(vector("valid: an active key")));
    await screen.findByRole("heading", { level: 1, name: "Levyrail verification" });
    expect((await screen.findByText("Verified")).className).toContain("lr-badge--success");
    expect(screen.getByText("The object is there as expected, read at the source.")).toBeTruthy();
    const rows = screen.getAllByRole("row").map((r) => r.textContent);
    expect(rows[0]).toBe("CheckResultChecked at");
    expect(rows.slice(1)).toEqual([
      "page_foundpassed24 Dec 2026, 12:00 UTC",
      "titlepassed24 Dec 2026, 12:00 UTC",
    ]);
    expect(screen.getByText("Checked by Levyrail. Not run or approved by Levyrail.")).toBeTruthy();
    expect(
      screen.getByText(
        "A record of one check Levyrail made at the source: what was looked for and what was found.",
      ),
    ).toBeTruthy();
    expect(screen.getByRole("link", { name: "How to check it" }).getAttribute("href")).toBe(
      "https://levyrail.com/receipt-standard",
    );
    expect(screen.getByText("notion.create_page").tagName).toBe("CODE");
    expect(screen.getByRole("group", { name: "Signature" }).textContent).toBe(
      "Signed by Levyrail.",
    );
    const text = document.body.textContent;
    for (const h of HASHES) expect(text).not.toContain(h);
    expect(text).not.toMatch(/match(es)? verification/i);
    expect(text).not.toMatch(/anchor/i);
  });

  it.each([
    "valid: MISMATCH with its code and failed",
    "valid: UNVERIFIABLE no_credential, no checks, matched_by null",
    "valid: NOT_FOUND page_not_found",
    "valid: PENDING pending",
  ])(
    "%s: signed, but only VERIFIED is published; the generic not found, no field",
    async (name) => {
      open(at(vector(name)));
      expect((await screen.findByRole("alert")).textContent).toBe(
        "There is no public verification at this address.",
      );
      expect(screen.queryByText("notion.create_page")).toBeNull();
      // Rule 6, C9: "verified" is said for VERIFIED only.
      expect(document.body.textContent).not.toMatch(/verified/i);
    },
  );

  it("a retired key says so", async () => {
    open(at(vector("a retired key")));
    expect((await screen.findByRole("group", { name: "Signature" })).textContent).toBe(
      "Signed by Levyrail, with a key that has since been retired.",
    );
  });

  it("Copy receipt copies the JWS as served", async () => {
    const copied: string[] = [];
    const jws = vector("valid: an active key");
    open(at(jws), {
      check,
      copy: (t) => {
        copied.push(t);
        return Promise.resolve();
      },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Copy receipt (JWS)" }));
    await screen.findByText("Copied.");
    expect(copied).toEqual([jws]);
  });
});

describe("public verification: a clipboard that throws (C7 S2)", () => {
  it("no clipboard throws before any promise: it reads as a failed copy", async () => {
    open(at(vector("valid: an active key")), {
      check,
      copy: () => {
        throw new TypeError("navigator.clipboard is undefined");
      },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Copy receipt (JWS)" }));
    await screen.findByText("Could not copy.");
  });
});

describe("public verification: nothing shown unless the signature checks out", () => {
  it.each([
    "one byte of the payload changed (the verdict)",
    "a revoked key",
    "another issuer in the payload",
    "an action receipt's JWS (typ levyrail-receipt+jws)",
  ])("%s: one line, no field", async (name) => {
    open(at(vector(name)));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(
      "This verification's signature does not check out, so nothing of it is shown.",
    );
    expect(alert.getAttribute("data-tone")).toBe("warning");
    expect(screen.queryByText("notion.create_page")).toBeNull();
    expect(screen.queryByText("Verified")).toBeNull();
  });

  it("an unknown kid: not checked, no field", async () => {
    open(at(vector("a kid not in the JWKS")));
    expect((await screen.findByRole("alert")).textContent).toMatch(/could not be checked/);
    expect(screen.queryByText("notion.create_page")).toBeNull();
  });

  it("no issuer in this build: not checked, the keys never asked", async () => {
    const calls = open(at(vector("valid: an active key")), { check: undefined });
    expect((await screen.findByRole("alert")).textContent).toMatch(/could not be checked/);
    expect(calls).not.toContain(KEYS);
    expect(screen.queryByText("notion.create_page")).toBeNull();
  });

  it("keys not served: not checked, and Try again checks again", async () => {
    let keys = 0;
    open({
      "/public/verifications/pub_a": () => json(200, answer(vector("valid: an active key"))),
      [KEYS]: () => (++keys === 1 ? json(503, {}) : json(200, JWKS)),
    });
    expect((await screen.findByRole("alert")).textContent).toMatch(/could not be checked/);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByRole("heading", { level: 1, name: "Levyrail verification" });
  });

  it.each([
    ["an extra field", { ...answer("a.b.c"), external: HASHES[2] }],
    ["another schema", { ...answer("a.b.c"), schema: "levyrail.public_receipt.v1" }],
    ["no jws", { ...answer("a.b.c"), signature: { kid: "k", jwt: "a.b.c" } }],
  ])("an answer with %s is not shown", async (_c, body) => {
    open({ "/public/verifications/pub_a": () => json(200, body) });
    await screen.findByText("Could not load this verification.");
  });

  it("404: the generic not found", async () => {
    open({
      "/public/verifications/pub_a": () =>
        json(404, { type: "about:blank", title: "Not Found", status: 404, code: "not_found" }),
    });
    expect((await screen.findByRole("alert")).textContent).toBe(
      "There is no public verification at this address.",
    );
  });

  it.each([["x"], ["a.!!.c"], ["a.bm90IGpzb24.c"], ["a.eyJ2ZXJpZmljYXRpb25faWQiOjF9.c"]])(
    "namedVerificationId(%s) is null",
    (jws) => {
      expect(namedVerificationId(jws)).toBeNull();
    },
  );
});

describe("public verification: /rv/ in Root, behind its build flag", () => {
  const mount = (path: string, on: boolean, calls: string[]) => {
    window.history.replaceState(null, "", path);
    render(
      <Root
        client={client({ "/public/verifications/pub_b": () => json(404, {}) }, calls)}
        humanCheck={() => Promise.reject(new Error("not used"))}
        publicPages={{ publicMetrics: false, planReservations: false, publicVerifications: on }}
      />,
    );
  };

  it("on: /rv/<id> is the page, its tab is named, and it reads the public route", async () => {
    const calls: string[] = [];
    mount("/rv/pub_b", true, calls);
    await screen.findByRole("heading", { level: 1, name: "Levyrail verification" });
    expect(document.title).toBe(PUBLIC_VERIFICATION_TITLE);
    expect(calls).toContain("/public/verifications/pub_b");
  });

  it("C7 S1: a re-render of Root does not read the verification again", async () => {
    // With an issuer, the check is an object: a fresh one per render would restart the read.
    vi.stubEnv("VITE_RECEIPT_ISSUER", ISSUER);
    const calls: string[] = [];
    window.history.replaceState(null, "", "/rv/pub_b");
    const c = client({ "/public/verifications/pub_b": () => json(404, {}) }, calls);
    const root = (
      <Root
        client={c}
        humanCheck={() => Promise.reject(new Error("not used"))}
        publicPages={{ publicMetrics: false, planReservations: false, publicVerifications: true }}
      />
    );
    const { rerender } = render(root);
    await waitFor(() => {
      expect(calls).toContain("/public/verifications/pub_b");
    });
    rerender(
      <Root
        client={c}
        humanCheck={() => Promise.reject(new Error("not used"))}
        publicPages={{ publicMetrics: false, planReservations: false, publicVerifications: true }}
      />,
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(calls.filter((u) => u === "/public/verifications/pub_b")).toHaveLength(1);
  });

  it("on: /rv/a/b is the same 404, with no request", async () => {
    const calls: string[] = [];
    mount("/rv/a/b", true, calls);
    expect((await screen.findByRole("alert")).textContent).toBe(
      "There is no public verification at this address.",
    );
    expect(calls.filter((c) => c.startsWith("/public/"))).toEqual([]);
  });

  it("off: the planned route is never asked", async () => {
    const calls: string[] = [];
    mount("/rv/pub_b", false, calls);
    await new Promise((r) => setTimeout(r, 20));
    expect(calls.filter((c) => c.startsWith("/public/verifications"))).toEqual([]);
    expect(document.title).not.toBe(PUBLIC_VERIFICATION_TITLE);
  });
});
