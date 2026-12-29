// The signature line of a receipt (ADR-018 §6, §7) when the check cannot finish, and the version a
// valid signature must sign (C4's review of #1434, 7748863372, nits):
// - a `valid` verdict for a version older than the latest the receipt lists does not check out;
// - the keys answered as 200 but not JSON, a network failure, a request over the client's limit,
//   a verifier that throws synchronously, and a verifier that never settles each end in "could not
//   be checked", which claims nothing either way.
// Two tenants (rule 16): receipts of two orgs on two sites.
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApiClient } from "../src/api.js";
import { ReceiptSignature } from "../src/ReceiptSignature.js";
import type { ReceiptVerifier } from "../src/receipt-verdict.js";

afterEach(cleanup);

const ISS = "https://api.levyrail.example";
const JWKS = { keys: [{ kty: "OKP", crv: "Ed25519", kid: "k2", x: "AAAA" }] };
const pay = (receipt_version: number) => ({
  iss: ISS,
  receipt_version,
  execution: { status: "SUCCEEDED", closed_at: "2026-12-02T09:59:00.000Z" },
  verification: { status: "VERIFIED", evidence_level: "readback", checks: [] },
});
const label = (receipt_version: number, kid: string, signed_at: string) => ({
  receipt_version,
  kid,
  jws: "h.p.s",
  signed_at,
});
const receipt = (n: string, host: string, signatures: unknown[]) => ({
  schema: "levyrail.public_receipt.v1",
  action_id: `00000000-0000-4000-8000-000000000${n}`,
  target: { host },
  signatures,
  unsigned_reason: null,
});
// Org A's receipt has two signed versions; org B's has one.
const SIGNED_A = receipt("a01", "blog-a.example", [
  label(2, "k2", "2026-12-02T10:00:00Z"),
  label(1, "k1", "2026-12-01T10:00:00Z"),
]);
const SIGNED_B = receipt("b01", "shop-b.example", [label(1, "kb", "2026-12-03T10:00:00Z")]);
const valid = (version: number, kid: string) => ({
  verdict: "valid",
  version,
  kid,
  payload: pay(version),
  older_revoked: false,
});

const note = () => screen.queryByRole("group", { name: "Signature" });
const settle = () => act(() => new Promise<void>((r) => setTimeout(r, 0)));
const wait = (ms: number) => act(() => new Promise<void>((r) => setTimeout(r, ms)));
const COULD_NOT = /^The signature could not be checked right now\./;
const NOT_OK = "This signature does not check out";

/** The line alone, with keys answered by `keys` and the client's own limit `limitMs`. */
function line(
  r: unknown,
  verifier: ReceiptVerifier,
  keys: () => Promise<Response>,
  { limitMs, timeoutMs }: { limitMs?: number; timeoutMs?: number } = {},
) {
  const client = createApiClient(
    () => keys(),
    () => "",
    limitMs === undefined ? {} : { timeoutMs: limitMs },
  );
  return render(
    <ReceiptSignature
      client={client}
      receipt={r}
      check={{ verifier, expectedIssuer: ISS }}
      {...(timeoutMs === undefined ? {} : { timeoutMs })}
    />,
  );
}
const jwks = () =>
  Promise.resolve(
    new Response(JSON.stringify(JWKS), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }),
  );

describe("a valid signature speaks for the latest version only", () => {
  it("valid for the latest version listed: signed", async () => {
    line(SIGNED_A, () => Promise.resolve(valid(2, "k2")), jwks);
    await settle();
    expect(note()?.textContent).toMatch(/^Signed by Levyrail \(version 2\), key k2\./);
  });

  it("valid for an older version while a later one is listed: does not check out", async () => {
    line(SIGNED_A, () => Promise.resolve(valid(1, "k1")), jwks);
    await settle();
    expect(note()?.textContent).toBe(NOT_OK);
  });

  it("org B's single version is its latest: signed", async () => {
    line(SIGNED_B, () => Promise.resolve(valid(1, "kb")), jwks);
    await settle();
    expect(note()?.textContent).toMatch(/^Signed by Levyrail \(version 1\), key kb\./);
  });

  it.each([["3"], ["1"], [null], [0]])(
    "a label whose version is %j, not a version: does not check out",
    async (v) => {
      const odd = receipt("a02", "blog-a.example", [
        label(2, "k2", "2026-12-02T10:00:00Z"),
        { ...label(1, "k1", "2026-12-01T10:00:00Z"), receipt_version: v },
      ]);
      line(odd, () => Promise.resolve(valid(2, "k2")), jwks);
      await settle();
      expect(note()?.textContent).toBe(NOT_OK);
    },
  );

  it("a very long list of labels is read without a stack overflow", async () => {
    const many = [
      label(2, "k2", "2026-12-02T10:00:00Z"),
      ...Array.from({ length: 200_000 }, () => label(1, "k1", "2026-12-01T10:00:00Z")),
    ];
    line(receipt("a03", "blog-a.example", many), () => Promise.resolve(valid(2, "k2")), jwks);
    await settle();
    expect(note()?.textContent).toMatch(/^Signed by Levyrail \(version 2\)/);
  });
});

describe("when the check cannot finish, nothing is claimed", () => {
  const ok: ReceiptVerifier = () => Promise.resolve(valid(2, "k2"));

  it("the keys answered 200 but not JSON", async () => {
    line(SIGNED_A, ok, () =>
      Promise.resolve(
        new Response("<html>not keys</html>", {
          status: 200,
          headers: { "Content-Type": "text/html" },
        }),
      ),
    );
    await settle();
    expect(note()?.textContent).toMatch(COULD_NOT);
  });

  it.each([
    ["an empty body", ""],
    ["an object with no keys", "{}"],
    ["keys that are not a list", '{"keys":{}}'],
    ["a list, not an object", "[]"],
  ])("the keys answered 200 with %s: not keys, so could not be checked", async (_why, body) => {
    line(
      SIGNED_A,
      () => Promise.resolve({ verdict: "unknown_kid" }),
      () =>
        Promise.resolve(
          new Response(body, { status: 200, headers: { "Content-Type": "application/json" } }),
        ),
    );
    await settle();
    expect(note()?.textContent).toMatch(COULD_NOT);
  });

  it("the keys request fails on the network", async () => {
    line(SIGNED_A, ok, () => Promise.reject(new TypeError("network")));
    await settle();
    expect(note()?.textContent).toMatch(COULD_NOT);
  });

  it("the keys request runs over the client's limit", async () => {
    line(SIGNED_A, ok, () => new Promise<Response>(() => undefined), { limitMs: 20 });
    await wait(60);
    expect(note()?.textContent).toMatch(COULD_NOT);
  });

  it("the verifier throws synchronously", async () => {
    line(
      SIGNED_A,
      () => {
        throw new Error("bug");
      },
      jwks,
    );
    await settle();
    expect(note()?.textContent).toMatch(COULD_NOT);
  });

  it("the verifier never settles: after its limit the line says it could not be checked", async () => {
    // Fake timers: on real time a busy runner could pass the 20 ms limit before the first look
    // (ops #4 8054152621). The limit starts when the keys arrive; 19 ms on it still checks.
    vi.useFakeTimers({ shouldAdvanceTime: false });
    try {
      line(SIGNED_A, () => new Promise(() => undefined), jwks, { timeoutMs: 20 });
      await act(() => vi.advanceTimersByTimeAsync(19));
      expect(note()?.textContent).toBe("Checking the signature…");
      await act(() => vi.advanceTimersByTimeAsync(2));
      expect(note()?.textContent).toMatch(COULD_NOT);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a limit that is not a usable delay falls back to the default, not to an instant failure", async () => {
    line(SIGNED_A, () => new Promise(() => undefined), jwks, { timeoutMs: Infinity });
    await wait(30);
    expect(note()?.textContent).toBe("Checking the signature…");
  });

  it("unmounted while the keys are on their way: the verifier is never called", async () => {
    let keys: (r: Response) => void = () => undefined;
    let calls = 0;
    const view = line(
      SIGNED_A,
      () => {
        calls += 1;
        return Promise.resolve(valid(2, "k2"));
      },
      () => new Promise<Response>((r) => (keys = r)),
    );
    await settle();
    view.unmount();
    keys(
      new Response(JSON.stringify(JWKS), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    await settle();
    expect(calls).toBe(0);
  });

  it("a verdict that comes before the limit is shown", async () => {
    line(
      SIGNED_A,
      () =>
        new Promise((r) =>
          setTimeout(() => {
            r(valid(2, "k2"));
          }, 5),
        ),
      jwks,
      {
        timeoutMs: 40,
      },
    );
    await wait(80);
    expect(note()?.textContent).toMatch(/^Signed by Levyrail \(version 2\)/);
  });
});
