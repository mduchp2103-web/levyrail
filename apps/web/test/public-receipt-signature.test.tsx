// The public receipt checks its signatures in the browser (ADR-018 §6) and says the result in the
// words of ADR-018 §7.
// - Only with a verifier, and only when `signatures` is a non-empty array, are the receipt keys
//   asked (`/.well-known/levyrail-receipt-keys.json`) and the verifier run.
// - Without a verifier (today: C3's PR 2c is not on main) present signatures show no line.
// - Each verdict gets its §7 words; an unknown or ill-formed verdict "does not check out".
// - While checking, and after a failure, the line keeps its place; a failure claims nothing and
//   offers to try again.
// Two tenants (rule 16): receipts of two orgs on two sites.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useLayoutEffect } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { createApiClient } from "../src/api.js";
import { PublicReceiptPage } from "../src/PublicReceipt.js";
import { ReceiptSignature } from "../src/ReceiptSignature.js";
import type { ReceiptVerifier } from "../src/receipt-verdict.js";

afterEach(cleanup);

const KEYS = "/.well-known/levyrail-receipt-keys.json";
/** This deployment's issuer, as configured; the keys file and the receipt never choose it. */
const ISS = "https://api.levyrail.example";
const pay = (receipt_version: number, iss = ISS) => ({
  iss,
  receipt_version,
  execution: { status: "SUCCEEDED", closed_at: "2026-12-02T09:59:00.000Z" },
  verification: { status: "VERIFIED", evidence_level: "readback", checks: [] },
});
const JWKS = { keys: [{ kty: "OKP", crv: "Ed25519", kid: "k2", x: "AAAA" }] };
const label = (receipt_version: number, kid: string, signed_at: string) => ({
  receipt_version,
  kid,
  jws: "h.p.s",
  signed_at,
});
const receipt = (n: string, host: string, extra: Record<string, unknown>) => ({
  schema: "levyrail.public_receipt.v1",
  action_id: `00000000-0000-4000-8000-000000000${n}`,
  type: "cms.publish_post",
  snapshot: { hash: n.repeat(64 / n.length) },
  target: { host },
  verification: {
    checks: [{ check: "public_url", result: "pass", checked_at: "2026-12-01T00:00:01Z" }],
  },
  ...extra,
});
const SIGNED_A = receipt("a01", "blog-a.example", {
  signatures: [label(2, "k2", "2026-12-02T10:00:00Z"), label(1, "k1", "2026-12-01T10:00:00Z")],
  unsigned_reason: null,
});
const SIGNED_B = receipt("b01", "shop-b.example", {
  signatures: [label(1, "kb", "2026-12-03T10:00:00Z")],
  unsigned_reason: null,
});

type Answer = () => Promise<Response>;
const json = (status: number, body: unknown) =>
  Promise.resolve(
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    }),
  );

/** A signed-out reader; `answers` by path, every request recorded. */
function show(
  answers: Record<string, Answer>,
  verifier: ReceiptVerifier | undefined,
  publicId = "pub_a",
) {
  const calls: string[] = [];
  const client = createApiClient(
    (url) => {
      const key = url instanceof Request ? url.url : url.toString();
      calls.push(key);
      const a = answers[key];
      return a ? a() : Promise.reject(new TypeError("network"));
    },
    () => "",
  );
  const view = render(
    <PublicReceiptPage
      client={client}
      publicId={publicId}
      signatureCheck={verifier && { verifier, expectedIssuer: ISS }}
    />,
  );
  return { calls, client, view };
}
const receiptA = (r: unknown = SIGNED_A) => ({
  "/public/receipts/pub_a": () => json(200, r),
  [KEYS]: () => json(200, JWKS),
});
const shown = () => screen.findByRole("heading", { name: "Levyrail receipt" });
const note = () => screen.queryByRole("group", { name: "Signature" });
const settle = () => act(() => new Promise<void>((r) => setTimeout(r, 0)));
/** A verifier that answers `verdict` and records what it was given. */
function says(verdict: unknown) {
  const seen: Array<[unknown, unknown]> = [];
  const v: ReceiptVerifier = (r, k) => {
    seen.push([r, k]);
    return Promise.resolve(verdict);
  };
  return { v, seen };
}
async function lineFor(verdict: unknown, r: unknown = SIGNED_A) {
  show(receiptA(r), says(verdict).v);
  await shown();
  await settle();
  return note();
}

describe("public receipt: signatures checked by the verifier (ADR-018 §6, §7)", () => {
  it("without a verifier, present signatures show no line and the keys are never asked", async () => {
    const { calls } = show(receiptA(), undefined);
    await shown();
    await settle();
    expect(note()).toBeNull();
    expect(calls).toEqual(["/public/receipts/pub_a"]);
    expect(document.body.textContent).not.toMatch(/signed/i);
  });

  it.each([
    ["signatures []", { signatures: [], unsigned_reason: "not_signed_yet" }],
    ["no signatures field", {}],
    ["signatures not an array", { signatures: { 0: "x" } }],
  ])("%s: the verifier is not run and the keys are not asked", async (_, extra) => {
    const { v, seen } = says({ verdict: "valid" });
    const { calls } = show(receiptA(receipt("a01", "blog-a.example", extra)), v);
    await shown();
    await settle();
    expect(seen).toHaveLength(0);
    expect(calls).toEqual(["/public/receipts/pub_a"]);
  });

  it("the verifier gets the receipt exactly as answered and the keys from the keys route", async () => {
    const { v, seen } = says({ verdict: "unknown_kid", version: 2 });
    const { calls } = show(receiptA(), v);
    await shown();
    await settle();
    expect(calls).toEqual(["/public/receipts/pub_a", KEYS]);
    expect(seen).toEqual([[SIGNED_A, JWKS]]);
  });

  it("valid: signed by Levyrail with the version, the key and when Levyrail recorded it", async () => {
    const line = await lineFor({
      verdict: "valid",
      version: 2,
      kid: "k2",
      payload: { ...pay(2), target: { host: "blog-a.example" } },
      older_revoked: false,
    });
    expect(line?.textContent).toBe(
      "Signed by Levyrail (version 2), key k2. 2026-12-02T10:00:00Z, recorded by Levyrail (not part of the signature).",
    );
    expect(line?.getAttribute("data-tone")).toBe("neutral");
    expect(document.body.textContent).not.toMatch(/verified signature|signature verified/i);
  });

  it("valid_key_retired with an earlier revoked key says both", async () => {
    const line = await lineFor({
      verdict: "valid_key_retired",
      version: 2,
      kid: "k2",
      payload: pay(2),
      older_revoked: true,
    });
    expect(line?.textContent).toContain("key k2, key since retired.");
    expect(line?.textContent).toContain("Note: an earlier version's signature used a revoked key.");
  });

  it.each([
    ["no label for that version and key", { version: 3, kid: "k2" }],
    ["a label of another key", { version: 2, kid: "k1" }],
    ["version not a whole number", { version: 1.5, kid: "k2" }],
    ["no kid", { version: 2, kid: "" }],
  ])("valid but %s: does not check out", async (_, part) => {
    const line = await lineFor({
      verdict: "valid",
      payload: pay(typeof part.version === "number" ? part.version : 2),
      older_revoked: false,
      ...part,
    });
    expect(line?.textContent).toBe("This signature does not check out");
    expect(line?.getAttribute("data-tone")).toBe("warning");
  });

  it("key_revoked: no longer trusted, with the day, as a warning", async () => {
    const line = await lineFor({
      verdict: "key_revoked",
      version: 2,
      kid: "k2",
      revoked_at: "2026-12-10T08:00:00Z",
    });
    expect(line?.textContent).toBe(
      "Signature no longer trusted: Levyrail revoked this key on 2026-12-10",
    );
    expect(line?.getAttribute("data-tone")).toBe("warning");
  });

  it("key_revoked with no date: no longer trusted, no date invented", async () => {
    const line = await lineFor({ verdict: "key_revoked", version: 2, kid: "k2", revoked_at: null });
    expect(line?.textContent).toBe("Signature no longer trusted: Levyrail revoked this key");
    expect(line?.getAttribute("data-tone")).toBe("warning");
  });

  it("key_revoked with a date that is not one: does not check out", async () => {
    const line = await lineFor({ verdict: "key_revoked", version: 2, kid: "k2", revoked_at: 7 });
    expect(line?.textContent).toBe("This signature does not check out");
  });

  it("key_revoked while the receipt says why it is not signed: the amended §7 sentence", async () => {
    const r = { ...SIGNED_A, unsigned_reason: "not_signed_yet" };
    const line = await lineFor(
      { verdict: "key_revoked", version: 1, kid: "k1", revoked_at: "2026-12-10T08:00:00Z" },
      r,
    );
    expect(line?.textContent).toBe(
      "Not signed; an earlier version's signature is no longer trusted: Levyrail revoked its key on 2026-12-10",
    );
    expect(line?.getAttribute("data-tone")).toBe("warning");
  });

  it.each([
    ["unknown_kid"],
    ["invalid_signature"],
    ["malformed"],
    ["wrong_issuer"],
    ["payload_mismatch"],
    ["key_revoked_anchored_before"],
    ["a_verdict_added_later"],
  ])("%s: this signature does not check out", async (verdict) => {
    const line = await lineFor({ verdict, version: 2, fields: ["type"] });
    expect(line?.textContent).toBe("This signature does not check out");
    expect(line?.getAttribute("data-tone")).toBe("warning");
  });

  it.each([[null], ["valid"], [{}], [{ verdict: 3 }]])(
    "an answer that is not a verdict (%j): does not check out",
    async (verdict) => {
      const line = await lineFor(verdict);
      expect(line?.textContent).toBe("This signature does not check out");
    },
  );

  it("unsigned from the verifier: the not-signed words of its reason", async () => {
    const line = await lineFor({ verdict: "unsigned", unsigned_reason: "held_for_review" });
    expect(line?.textContent).toBe("Not signed: held for review by Levyrail");
    expect(line?.getAttribute("data-tone")).toBe("neutral");
  });

  const older = (unsigned_reason: string, inner = "valid") => ({
    verdict: "older_version_signed",
    version: 1,
    unsigned_reason,
    inner,
    kid: "k1",
    payload: pay(1),
  });
  it.each([
    [
      older("not_signed_yet"),
      "Not signed yet: this content is newer than version 1, which was signed by Levyrail. Version 1 recorded execution SUCCEEDED and verification VERIFIED. What is shown here is not covered by that signature.",
    ],
    [
      older("held_for_review"),
      "Not signed: held for review by Levyrail; version 1 was signed by Levyrail. Version 1 recorded execution SUCCEEDED and verification VERIFIED. What is shown here is not covered by that signature.",
    ],
    [
      older("a_reason_added_later"),
      "Not signed; version 1 was signed by Levyrail. Version 1 recorded execution SUCCEEDED and verification VERIFIED. What is shown here is not covered by that signature.",
    ],
    [
      older("not_signed_yet", "valid_key_retired"),
      "Not signed yet: this content is newer than version 1, which was signed by Levyrail, key since retired. Version 1 recorded execution SUCCEEDED and verification VERIFIED. What is shown here is not covered by that signature.",
    ],
  ])(
    "older_version_signed %#: neutral, and says the shown content is not covered",
    async (v, words) => {
      const line = await lineFor(v);
      expect(line?.textContent).toBe(words);
      expect(line?.getAttribute("data-tone")).toBe("neutral");
    },
  );

  it.each([
    ["an inner verdict that is not valid", older("not_signed_yet", "key_revoked")],
    ["no version", { ...older("not_signed_yet"), version: null }],
  ])("older_version_signed with %s: does not check out", async (_, v) => {
    const line = await lineFor(v);
    expect(line?.textContent).toBe("This signature does not check out");
  });

  it("while checking, the line is in place and says so; the checks below do not move", async () => {
    let release: ((r: Response) => void) | null = null;
    show(
      {
        "/public/receipts/pub_a": () => json(200, SIGNED_A),
        [KEYS]: () => new Promise<Response>((r) => (release = r)),
      },
      says({ verdict: "unknown_kid", version: 2 }).v,
    );
    await shown();
    expect(note()?.textContent).toBe("Checking the signature…");
    const region = note()?.parentElement;
    expect(region?.getAttribute("aria-live")).toBe("polite");
    // The keys' body is already read: a real stream can take longer than any wait on a busy runner
    // (main 47c2de91, 917bdccf), so the test holds no timing of its own.
    const keys = new Response(null, {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
    Object.defineProperty(keys, "text", { value: () => Promise.resolve(JSON.stringify(JWKS)) });
    // The keys are asked for after the receipt is shown; on a busy runner that can come later
    // than this line, so the answer is given only once they have been asked for.
    await waitFor(() => {
      expect(release).not.toBeNull();
    });
    await act(async () => {
      release?.(keys);
      await Promise.resolve();
    });
    await waitFor(
      () => {
        expect(note()?.textContent).toBe("This signature does not check out");
      },
      { timeout: 5_000 },
    );
    expect(note()?.parentElement).toBe(region);
  });

  it("keys not served (503): claims nothing, and Try again asks again", async () => {
    let keys = 0;
    const { calls } = show(
      {
        "/public/receipts/pub_a": () => json(200, SIGNED_A),
        [KEYS]: () =>
          ++keys === 1
            ? json(503, { type: "about:blank", status: 503, code: "service_unavailable" })
            : json(200, JWKS),
      },
      says({ verdict: "valid", version: 2, kid: "k2", payload: pay(2), older_revoked: false }).v,
    );
    await shown();
    await settle();
    expect(note()?.textContent).toMatch(/^The signature could not be checked right now\./);
    expect(note()?.getAttribute("data-tone")).toBe("neutral");
    expect(document.body.textContent).not.toMatch(/Signed by|does not check out/);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await settle();
    expect(calls.filter((c) => c === KEYS)).toHaveLength(2);
    expect(note()?.textContent).toMatch(/^Signed by Levyrail \(version 2\)/);
  });

  it("a verifier that throws: claims nothing", async () => {
    show(receiptA(), () => Promise.reject(new Error("bug")));
    await shown();
    await settle();
    expect(note()?.textContent).toMatch(/^The signature could not be checked right now\./);
  });

  it("two tenants: a late verdict for org A's receipt is not shown on org B's", async () => {
    let answerA: (v: unknown) => void = () => undefined;
    const asked: string[] = [];
    const host = (r: unknown) =>
      String((r as { target?: { host?: unknown } } | null)?.target?.host);
    const verifier: ReceiptVerifier = (r) => {
      asked.push(host(r));
      return host(r) === "blog-a.example"
        ? new Promise((res) => (answerA = res))
        : Promise.resolve({ verdict: "unknown_kid", version: 1 });
    };
    const answers = {
      ...receiptA(),
      "/public/receipts/pub_b": () => json(200, SIGNED_B),
    };
    const { client, view } = show(answers, verifier, "pub_a");
    await shown();
    await settle();
    expect(asked).toEqual(["blog-a.example"]); // org A's verdict is pending at the switch
    expect(note()?.textContent).toBe("Checking the signature…");
    view.rerender(
      <PublicReceiptPage
        client={client}
        publicId="pub_b"
        signatureCheck={{ verifier, expectedIssuer: ISS }}
      />,
    );
    await screen.findByText("shop-b.example");
    await settle();
    expect(asked).toEqual(["blog-a.example", "shop-b.example"]);
    await act(async () => {
      answerA({ verdict: "valid", version: 2, kid: "k2", payload: pay(2), older_revoked: false });
      await new Promise<void>((r) => setTimeout(r, 0));
    });
    expect(note()?.textContent).toBe("This signature does not check out");
    expect(document.body.textContent).not.toMatch(/blog-a\.example|Signed by/);
  });

  it("valid while the receipt itself says why it is not signed: does not check out", async () => {
    const line = await lineFor(
      { verdict: "valid", version: 2, kid: "k2", payload: pay(2), older_revoked: false },
      { ...SIGNED_A, unsigned_reason: "held_for_review" },
    );
    expect(line?.textContent).toBe("This signature does not check out");
  });

  it.each([
    ["no older_revoked", { verdict: "valid", version: 2, kid: "k2", payload: pay(2) }, SIGNED_A],
    [
      "a label with no signed_at",
      { verdict: "valid", version: 2, kid: "k2", payload: pay(2), older_revoked: false },
      { ...SIGNED_A, signatures: [{ receipt_version: 2, kid: "k2", jws: "h.p.s" }] },
    ],
    [
      "a signed_at that is not a UTC instant",
      { verdict: "valid", version: 2, kid: "k2", payload: pay(2), older_revoked: false },
      { ...SIGNED_A, signatures: [label(2, "k2", "yesterday, around noon")] },
    ],
    [
      "a revoked_at with an offset",
      { verdict: "key_revoked", version: 2, kid: "k2", revoked_at: "2026-12-10T23:30:00-05:00" },
      SIGNED_A,
    ],
    [
      "a revoked_at that is no date",
      { verdict: "key_revoked", version: 2, kid: "k2", revoked_at: "9999-99-99T00:00:00Z" },
      SIGNED_A,
    ],
  ])("%s: does not check out", async (_, v, r) => {
    const line = await lineFor(v, r);
    expect(line?.textContent).toBe("This signature does not check out");
  });

  it("key_revoked with no date while the receipt says why it is not signed", async () => {
    const line = await lineFor(
      { verdict: "key_revoked", version: 1, kid: "k1", revoked_at: null },
      { ...SIGNED_A, unsigned_reason: "not_signed_yet" },
    );
    expect(line?.textContent).toBe(
      "Not signed; an earlier version's signature is no longer trusted: Levyrail revoked its key",
    );
  });

  it("Try again after a verifier that threw: checks again, and the focus stays in the line", async () => {
    let runs = 0;
    const verifier: ReceiptVerifier = () =>
      ++runs === 1
        ? Promise.reject(new Error("bug"))
        : Promise.resolve({ verdict: "unknown_kid", version: 2 });
    show(receiptA(), verifier);
    await shown();
    await settle();
    const region = note()?.parentElement;
    const again = screen.getByRole("button", { name: "Try again" });
    again.focus();
    fireEvent.click(again);
    expect(document.activeElement).toBe(region);
    await settle();
    expect(runs).toBe(2);
    expect(note()?.textContent).toBe("This signature does not check out");
    expect(document.activeElement).toBe(region);
  });

  it("a new verifier function on each render does not check again", async () => {
    const { client, view, calls } = show(
      receiptA(),
      says({ verdict: "unknown_kid", version: 2 }).v,
    );
    await shown();
    await settle();
    view.rerender(
      <PublicReceiptPage
        client={client}
        publicId="pub_a"
        signatureCheck={{
          verifier: says({ verdict: "unknown_kid", version: 2 }).v,
          expectedIssuer: ISS,
        }}
      />,
    );
    await settle();
    expect(calls.filter((c) => c === KEYS)).toHaveLength(1);
    expect(note()?.textContent).toBe("This signature does not check out");
  });

  it("the line itself: a late verdict for receipt A is dropped once it shows receipt B", async () => {
    let answerA: (v: unknown) => void = () => undefined;
    const verifier: ReceiptVerifier = (r) =>
      r === SIGNED_A
        ? new Promise((res) => (answerA = res))
        : Promise.resolve({ verdict: "unknown_kid", version: 1 });
    const client = createApiClient(
      () => json(200, JWKS),
      () => "",
    );
    const view = render(
      <ReceiptSignature
        client={client}
        receipt={SIGNED_A}
        check={{ verifier, expectedIssuer: ISS }}
      />,
    );
    await settle();
    expect(note()?.textContent).toBe("Checking the signature…");
    view.rerender(
      <ReceiptSignature
        client={client}
        receipt={SIGNED_B}
        check={{ verifier, expectedIssuer: ISS }}
      />,
    );
    await settle();
    expect(note()?.textContent).toBe("This signature does not check out");
    await act(async () => {
      answerA({ verdict: "valid", version: 2, kid: "k2", payload: pay(2), older_revoked: false });
      await new Promise<void>((r) => setTimeout(r, 0));
    });
    expect(note()?.textContent).toBe("This signature does not check out");
  });

  // S2 (C4): the issuer is this deployment's, passed in; never the keys file's or the receipt's.
  it("the verifier is told the configured issuer, not the keys file's nor the receipt's", async () => {
    const seen: unknown[] = [];
    const verifier: ReceiptVerifier = (_r, _k, options) => {
      seen.push(options);
      return Promise.resolve({ verdict: "unknown_kid", version: 2 });
    };
    show(
      {
        "/public/receipts/pub_a": () => json(200, { ...SIGNED_A, iss: "https://evil.example" }),
        [KEYS]: () => json(200, { ...JWKS, issuer: "https://evil.example" }),
      },
      verifier,
    );
    await shown();
    await settle();
    expect(seen).toEqual([{ expectedIssuer: ISS }]);
  });

  it.each([
    ["signed by another issuer", pay(2, "https://evil.example")],
    ["for another version", pay(1)],
    ["missing", undefined],
  ])("valid with a payload %s: never reads as signed", async (_, payload) => {
    const line = await lineFor({
      verdict: "valid",
      version: 2,
      kid: "k2",
      payload,
      older_revoked: false,
    });
    expect(line?.textContent).toBe("This signature does not check out");
  });

  // S1 (C4): older_version_signed shows what version M's signed payload says.
  it("older_version_signed shows version M's own execution and verification status", async () => {
    const line = await lineFor({
      verdict: "older_version_signed",
      version: 1,
      unsigned_reason: "not_signed_yet",
      inner: "valid",
      kid: "k1",
      payload: {
        ...pay(1),
        execution: { status: "FAILED", closed_at: "2026-12-01T09:00:00.000Z" },
        verification: { status: "NOT_CHECKED", evidence_level: null, checks: [] },
      },
    });
    expect(line?.textContent).toContain(
      "Version 1 recorded execution FAILED and verification NOT_CHECKED.",
    );
  });

  it.each([
    ["no payload", undefined],
    ["another issuer", pay(1, "https://evil.example")],
    ["another version", pay(2)],
    ["an execution status it never has", { ...pay(1), execution: { status: "RUNNING" } }],
    ["no verification status", { ...pay(1), verification: {} }],
  ])("older_version_signed with %s: does not check out", async (_, payload) => {
    const line = await lineFor({
      verdict: "older_version_signed",
      version: 1,
      unsigned_reason: "not_signed_yet",
      inner: "valid",
      kid: "k1",
      payload,
    });
    expect(line?.textContent).toBe("This signature does not check out");
  });

  // S3 (C4): a finished line is never shown against another receipt, not for one render.
  it("the line itself: after a swap to receipt B, A's finished line is never committed for B", async () => {
    const verifier: ReceiptVerifier = (r) =>
      r === SIGNED_A
        ? Promise.resolve({
            verdict: "valid",
            version: 2,
            kid: "k2",
            payload: pay(2),
            older_revoked: false,
          })
        : new Promise(() => undefined);
    const client = createApiClient(
      () => json(200, JWKS),
      () => "",
    );
    const commits: string[] = [];
    function Probe({ of }: { of: unknown }) {
      useLayoutEffect(() => {
        commits.push(
          `${of === SIGNED_A ? "A" : "B"}:${document.querySelector('[data-region="signature"]')?.textContent ?? ""}`,
        );
      });
      return null;
    }
    const at = (r: unknown) => (
      <>
        <ReceiptSignature client={client} receipt={r} check={{ verifier, expectedIssuer: ISS }} />
        <Probe of={r} />
      </>
    );
    const view = render(at(SIGNED_A));
    await settle();
    expect(note()?.textContent).toMatch(/^Signed by Levyrail \(version 2\)/);
    view.rerender(at(SIGNED_B));
    await settle();
    const forB = commits.filter((c) => c.startsWith("B:"));
    expect(forB.length).toBeGreaterThan(0);
    expect(forB.filter((c) => c.includes("Signed by"))).toEqual([]);
    expect(note()?.textContent).toBe("Checking the signature…");
  });
});
