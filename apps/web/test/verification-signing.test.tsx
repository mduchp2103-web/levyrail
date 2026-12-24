import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { VerificationPage } from "../src/VerificationPage.js";
import { readVerification, type VerificationApi } from "../src/verification.js";

/**
 * The owner's page while the signer runs (ADR-032 §3.6): a `201` carries `signature: "pending"`
 * and `GET` carries the JWS within seconds. The page says signing is in progress, reads again by
 * itself, and shows the key once the real answer carries it. If the signer is slow it stops and
 * offers "Check again". Two workspaces, each with its own verification and key.
 */
afterEach(cleanup);

const WORKSPACES = [
  { id: "01940000-0000-7000-8000-0000000000a1", kid: "lr-2026-12-a" },
  { id: "01940000-0000-7000-8000-0000000000b1", kid: "lr-2026-12-b" },
] as const;
const answer = (id: string, signature: unknown) => ({
  verification_id: id,
  state: "done",
  type: "notion.update_page",
  provider: "notion",
  account: null,
  object_id: "1f2e3d4c5b6a",
  since: "2026-12-23T09:00:00.000Z",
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
  signature,
  created_at: "2026-12-23T11:59:00.000Z",
  decided_at: "2026-12-23T11:59:02.000Z",
});
function api(...signatures: unknown[]): VerificationApi & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    getVerification: (id) => {
      calls.push(id);
      const s = signatures.shift();
      if (s === undefined) return new Promise(() => undefined);
      if (s instanceof Error) return Promise.reject(s);
      return Promise.resolve(readVerification(answer(id, s), id));
    },
  };
}
const facts = () => document.querySelector("dl")?.textContent ?? "";

describe.each(WORKSPACES)("verification $id", ({ id, kid }) => {
  const jws = { kid, jws: "aGVhZA.cGF5bG9hZA.c2ln" };

  it("pending: signing in progress, then the key once the answer carries it", async () => {
    const a = api("pending", "pending", jws);
    render(<VerificationPage api={a} id={id} signWaits={[1, 1, 1]} />);
    const line = await screen.findByText("Signing in progress. This page checks again by itself.");
    expect(line.getAttribute("role")).toBe("status");
    await screen.findByText(kid);
    expect(facts()).toContain(`Signed, key ${kid}`);
    expect(facts()).not.toContain("Signing in progress");
    expect(a.calls).toEqual([id, id, id]);
    // The re-reads are quiet: the verdict never left the page.
    expect(screen.getByText("Verified.")).toBeTruthy();
  });

  it("a slow signer: after the last wait the page stops and offers Check again", async () => {
    const a = api("pending", "pending", "pending", jws);
    render(<VerificationPage api={a} id={id} signWaits={[1, 1]} />);
    const again = await screen.findByRole("button", { name: "Check again" });
    expect(facts()).toContain("Not signed yet.");
    expect(a.calls).toEqual([id, id, id]);
    fireEvent.click(again);
    await screen.findByText(kid);
    expect(a.calls).toEqual([id, id, id, id]);
  });

  it("a failed re-read stops the waits and keeps what the page showed", async () => {
    const a = api("pending", new Error("network"));
    render(<VerificationPage api={a} id={id} signWaits={[1, 1, 1]} />);
    await screen.findByRole("button", { name: "Check again" });
    expect(screen.getByText("Verified.")).toBeTruthy();
    expect(a.calls).toEqual([id, id]);
  });

  it("already signed: one read, no signing line", async () => {
    const a = api(jws);
    render(<VerificationPage api={a} id={id} signWaits={[1, 1]} />);
    await screen.findByText(kid);
    await new Promise((r) => setTimeout(r, 20));
    expect(a.calls).toEqual([id]);
    expect(document.body.textContent).not.toContain("Signing in progress");
  });
});
