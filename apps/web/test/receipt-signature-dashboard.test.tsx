// The dashboard's private receipt checks present signatures the same way as the public receipt
// (ADR-018 §6, §7): only when a signature check is passed in, and only for a non-empty
// `signatures` array. The verifier gets the receipt exactly as the API answered. Without the
// check (production today: the verifier of PR 2c is not on main) nothing changes.
// Two tenants (rule 16): org A and org B, each reading its own receipt on its own site.
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createApiClient } from "../src/api.js";
import { createFakeApi } from "../src/fake-api.js";
import type { ActionReceipt } from "../src/levyrail-api.js";
import { ReceiptPage } from "../src/Receipt.js";
import type { ReceiptVerifier } from "../src/receipt-verdict.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

const KEYS = "/.well-known/levyrail-receipt-keys.json";
/** This deployment's issuer, as configured; never taken from the keys file or the receipt. */
const ISS = "https://api.levyrail.example";
const JWKS = { keys: [{ kty: "OKP", crv: "Ed25519", kid: "k-a", x: "AAAA" }] };
const label = (kid: string, signed_at: string) => ({
  receipt_version: 1,
  kid,
  jws: "h.p.s",
  signed_at,
});
const SIGNED: Record<string, { kid: string; at: string }> = {
  [ORG_A]: { kid: "k-a", at: "2026-12-02T10:00:00Z" },
  [ORG_B]: { kid: "k-b", at: "2026-12-03T11:00:00Z" },
};
const valid = (kid: string) => ({
  verdict: "valid",
  version: 1,
  kid,
  older_revoked: false,
  payload: { iss: ISS, receipt_version: 1 },
});

/** The receipt of `org`'s action, as the API answers it, with `extra` on top. */
async function answerOf(org: string, id: string, extra: Record<string, unknown>) {
  const fake = createFakeApi(twoOrgs());
  fake.signInAs(org);
  return { ...(await fake.getActionReceipt(id)), ...extra } as ActionReceipt;
}
const signedAnswer = (org: string, id: string) => {
  const s = SIGNED[org];
  if (s === undefined) throw new Error("no org");
  return answerOf(org, id, { signatures: [label(s.kid, s.at)], unsigned_reason: null });
};

/** A client that answers the keys route only; every request recorded. */
function keysClient(keys: () => Promise<Response> = () => Promise.resolve(json(JWKS))) {
  const calls: string[] = [];
  const client = createApiClient(
    (url) => {
      const key = url instanceof Request ? url.url : url.toString();
      calls.push(key);
      return key === KEYS ? keys() : Promise.reject(new TypeError("network"));
    },
    () => "",
  );
  return { client, calls };
}
const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
/** A verifier that answers by the receipt's org; records what it was given. */
function says(answer: (receipt: unknown) => Promise<unknown>) {
  const seen: unknown[] = [];
  const v: ReceiptVerifier = (r) => {
    seen.push(r);
    return answer(r);
  };
  return { v, seen };
}

const note = () => screen.queryByRole("group", { name: "Signature" });
const settle = () => act(() => new Promise<void>((r) => setTimeout(r, 0)));
const loaded = () => screen.findByRole("region", { name: "Execution" });

describe.each([
  ["org A", ORG_A, ACTION_A1],
  ["org B", ORG_B, ACTION_B1],
])("dashboard receipt signature, %s", (_name, org, id) => {
  it("(a) without a signature check, present signatures show no line and no keys are asked", async () => {
    const answer = await signedAnswer(org, id);
    const { calls } = keysClient();
    render(<ReceiptPage api={{ getActionReceipt: () => Promise.resolve(answer) }} id={id} />);
    await loaded();
    await settle();
    expect(note()).toBeNull();
    expect(calls).toEqual([]);
    expect(screen.queryByText(/signed/i)).toBeNull();
  });

  it("(b) a valid verdict gives the signed words of §7, never 'verified'", async () => {
    const answer = await signedAnswer(org, id);
    const s = SIGNED[org];
    if (s === undefined) throw new Error("no org");
    const { client, calls } = keysClient();
    const { v, seen } = says(() => Promise.resolve(valid(s.kid)));
    render(
      <ReceiptPage
        api={{ getActionReceipt: () => Promise.resolve(answer) }}
        id={id}
        signature={{ client, check: { verifier: v, expectedIssuer: ISS } }}
      />,
    );
    await loaded();
    await settle();
    const line = note()?.textContent ?? "";
    expect(line).toContain("Signed by Levyrail (version 1)");
    expect(line).toContain(s.kid);
    expect(line).toContain(s.at);
    expect(line).not.toMatch(/verified/i);
    expect(calls).toEqual([KEYS]);
    // The verifier checks the receipt exactly as the API answered it.
    expect(seen).toEqual([answer]);
    expect(seen[0]).toBe(answer);
  });

  it.each([
    ["rejects", () => Promise.reject(new Error("boom")), /could not be checked/],
    [
      "throws",
      () => {
        throw new Error("boom");
      },
      /could not be checked/,
    ],
    ["answers garbage", () => Promise.resolve("garbage"), /does not check out/],
    [
      "answers an unknown verdict",
      () => Promise.resolve({ verdict: "maybe" }),
      /does not check out/,
    ],
  ])("(c) a verifier that %s claims nothing signed", async (_case, answerFn, words) => {
    const answer = await signedAnswer(org, id);
    const { client } = keysClient();
    const v: ReceiptVerifier = () => answerFn();
    render(
      <ReceiptPage
        api={{ getActionReceipt: () => Promise.resolve(answer) }}
        id={id}
        signature={{ client, check: { verifier: v, expectedIssuer: ISS } }}
      />,
    );
    await loaded();
    await settle();
    expect(note()?.textContent).toMatch(words);
    expect(screen.queryByText(/^Signed/)).toBeNull();
    expect(document.body.textContent).not.toMatch(/Signed by Levyrail/);
  });

  it("(e) signatures [] still shows the not-signed line, with or without a signature check", async () => {
    const answer = await answerOf(org, id, { signatures: [], unsigned_reason: "not_signed_yet" });
    const { client, calls } = keysClient();
    const { v, seen } = says(() => Promise.resolve(valid("k-a")));
    const view = render(
      <ReceiptPage api={{ getActionReceipt: () => Promise.resolve(answer) }} id={id} />,
    );
    await loaded();
    expect(note()?.textContent).toBe("Not signed yet");
    expect(note()?.getAttribute("data-tone")).toBe("neutral");
    view.unmount();
    render(
      <ReceiptPage
        api={{ getActionReceipt: () => Promise.resolve(answer) }}
        id={id}
        signature={{ client, check: { verifier: v, expectedIssuer: ISS } }}
      />,
    );
    await loaded();
    await settle();
    expect(note()?.textContent).toBe("Not signed yet");
    expect(seen).toHaveLength(0);
    expect(calls).toEqual([]);
  });
});

describe("dashboard receipt signature, two orgs", () => {
  it("(d) org A's signed line is never shown against org B's receipt", async () => {
    const a = await signedAnswer(ORG_A, ACTION_A1);
    const b = await signedAnswer(ORG_B, ACTION_B1);
    const { client } = keysClient();
    // A's verdict is valid at once; B's verdict never comes, so only a stale line could say signed.
    const { v, seen } = says((r) =>
      r === a ? Promise.resolve(valid("k-a")) : new Promise<unknown>(() => undefined),
    );
    const check = { verifier: v, expectedIssuer: ISS };
    const api = (r: ActionReceipt) => ({ getActionReceipt: () => Promise.resolve(r) });
    const view = render(<ReceiptPage api={api(a)} id={ACTION_A1} signature={{ client, check }} />);
    await loaded();
    await settle();
    expect(note()?.textContent).toContain("Signed by Levyrail (version 1)");
    expect(note()?.textContent).toContain("k-a");

    view.rerender(<ReceiptPage api={api(b)} id={ACTION_B1} signature={{ client, check }} />);
    await screen.findByText(new RegExp(`action ${ACTION_B1}`));
    await settle();
    expect(document.body.textContent).not.toContain("k-a");
    expect(document.body.textContent).not.toMatch(/Signed by Levyrail/);
    expect(note()?.textContent).toBe("Checking the signature…");
    expect(seen).toEqual([a, b]);
  });
});
