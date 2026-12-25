import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApiClient } from "../src/api.js";
import { EvidencePackButton } from "../src/EvidencePackButton.js";
import {
  createPackApi,
  packWords,
  fetchPack,
  packDownloadOn,
  packFilename,
  packPath,
  type PackAnswer,
  type PackApi,
} from "../src/evidence-pack.js";
import { PublicReceiptPage } from "../src/PublicReceipt.js";
import { VerificationPage } from "../src/VerificationPage.js";
import { readVerification, type VerificationApi } from "../src/verification.js";

/**
 * The evidence pack download (ADR-034 §4.1, spec §6.6i; DRAFT for January). Two orgs: each
 * record's pack is asked on its own path and saved under its own name. Every failure is one line
 * that says nothing was downloaded; nothing says the pack checks out.
 */
afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
});

const ORGS = [
  { verification: "01940000-0000-7000-8000-0000000000a1", publicId: "AAAAAAAAAAAAAAAAAAAAAA" },
  { verification: "01940000-0000-7000-8000-0000000000b1", publicId: "BBBBBBBBBBBBBBBBBBBBBw" },
] as const;

const zip = () =>
  new Response(new Uint8Array([0x50, 0x4b, 3, 4]), {
    status: 200,
    headers: { "Content-Type": "application/zip" },
  });
const problem = (status: number, code: string, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify({ type: "about:blank", title: "x", status, code }), {
    status,
    headers: { "Content-Type": "application/problem+json", ...headers },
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

describe("packPath and packFilename", () => {
  it.each(ORGS)("org $verification: its own paths and names", ({ verification, publicId }) => {
    expect(packPath({ kind: "verification", id: verification })).toBe(
      `/v1/verifications/${verification}/evidence-pack`,
    );
    expect(packPath({ kind: "action", id: verification })).toBe(
      `/v1/actions/${verification}/evidence-pack`,
    );
    expect(packPath({ kind: "public", publicId })).toBe(
      `/public/receipts/${publicId}/evidence-pack`,
    );
    expect(packFilename({ kind: "verification", id: verification })).toBe(
      `levyrail-evidence-${verification}.zip`,
    );
    // The public route's file is named by the public id, never by an action id.
    expect(packFilename({ kind: "public", publicId })).toBe(`levyrail-evidence-${publicId}.zip`);
  });

  it.each(["", "../x", "01940000-0000-7000-8000-0000000000A1/../a", "x".repeat(36)])(
    "id %j: no path, and nothing is asked",
    async (id) => {
      expect(packPath({ kind: "action", id })).toBeNull();
      expect(packPath({ kind: "public", publicId: id })).toBeNull();
      const calls: string[] = [];
      expect(await fetchPack(client({}, calls), { kind: "action", id })).toEqual({
        kind: "missing",
      });
      expect(calls).toEqual([]);
    },
  );
});

describe("fetchPack: every answer in the closed set", () => {
  const t = { kind: "verification", id: ORGS[0].verification } as const;
  const path = `/v1/verifications/${ORGS[0].verification}/evidence-pack`;
  const at = (r: () => Response) => fetchPack(client({ [path]: r }), t);

  it("200 application/zip: the file, named by the record", async () => {
    const a = await at(zip);
    expect(a.kind).toBe("file");
    if (a.kind !== "file") return;
    expect(a.filename).toBe(`levyrail-evidence-${ORGS[0].verification}.zip`);
    expect(new Uint8Array(await a.blob.arrayBuffer())).toEqual(new Uint8Array([0x50, 0x4b, 3, 4]));
  });

  it.each<[string, () => Response, PackAnswer]>([
    ["404", () => problem(404, "not_found"), { kind: "missing" }],
    ["413 pack_too_large", () => problem(413, "pack_too_large"), { kind: "too_large" }],
    [
      "429 with Retry-After",
      () => problem(429, "rate_limited", { "Retry-After": "120" }),
      { kind: "rate_limited", retryAfterSeconds: 120 },
    ],
    [
      "403 csrf_failed",
      () => problem(403, "csrf_failed"),
      { kind: "refused", code: "csrf_failed" },
    ],
    ["503", () => problem(503, "unavailable"), { kind: "failed" }],
    [
      "200 that is a page, not a ZIP",
      () =>
        new Response("<html></html>", { status: 200, headers: { "Content-Type": "text/html" } }),
      { kind: "failed" },
    ],
  ])("%s", async (_c, r, want) => {
    expect(await at(r)).toEqual(want);
  });
});

describe("EvidencePackButton", () => {
  const target = { kind: "verification", id: ORGS[1].verification } as const;

  it("one press, one request; busy while it runs; then saved and said", async () => {
    let settle: (a: PackAnswer) => void = () => undefined;
    const asked: unknown[] = [];
    const pack: PackApi = {
      downloadPack: (t) => {
        asked.push(t);
        return new Promise((r) => {
          settle = r;
        });
      },
    };
    const saved: string[] = [];
    render(
      <EvidencePackButton pack={pack} target={target} save={(_b, name) => saved.push(name)} />,
    );
    const button = screen.getByRole("button", { name: /Download evidence pack/ });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(asked).toEqual([target]);
    expect(screen.getByRole("status").textContent).toBe("Preparing the evidence pack…");
    settle({ kind: "file", blob: new Blob(["x"]), filename: "levyrail-evidence-b.zip" });
    await screen.findByText("Evidence pack downloaded.");
    expect(saved).toEqual(["levyrail-evidence-b.zip"]);
  });

  it.each<[PackAnswer, string]>([
    [
      { kind: "too_large" },
      "This evidence pack is over 25 MiB, too large to build. Nothing was downloaded.",
    ],
    [{ kind: "missing" }, "There is no evidence pack for this receipt. Nothing was downloaded."],
    [
      { kind: "rate_limited", retryAfterSeconds: 120 },
      "Too many downloads for now. Try again in 2 min. Nothing was downloaded.",
    ],
    [{ kind: "failed" }, "The evidence pack could not be downloaded. Nothing was downloaded."],
  ])("%j: one line, nothing saved", async (answer, line) => {
    const saved: string[] = [];
    render(
      <EvidencePackButton
        pack={{ downloadPack: () => Promise.resolve(answer) }}
        target={target}
        save={(_b, n) => saved.push(n)}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Download evidence pack/ }));
    await waitFor(() => {
      expect(screen.getByRole("status").textContent).toBe(line);
    });
    expect(saved).toEqual([]);
  });
});

describe("review fixes (C9 8049820171, C12 8049865531, C7 8049936009)", () => {
  const verification = { kind: "verification", id: ORGS[0].verification } as const;
  const pub = { kind: "public", publicId: ORGS[1].publicId } as const;

  it("C9: the role refusal, other refusals, and the public 404 as the page's own line", () => {
    expect(packWords({ kind: "refused", code: "insufficient_role" }, verification)).toBe(
      "Your role cannot download this pack. Nothing was downloaded.",
    );
    expect(packWords({ kind: "refused", code: "x_y" }, verification)).toBe(
      "The evidence pack was refused (x_y). Nothing was downloaded.",
    );
    expect(packWords({ kind: "missing" }, pub)).toBe(
      "Not found. This receipt does not exist or is not public. Nothing was downloaded.",
    );
    expect(packWords({ kind: "missing" }, verification)).toBe(
      "There is no evidence pack for this receipt. Nothing was downloaded.",
    );
  });

  it("C7: a save the browser blocks reads as failed, and the line is a failure", async () => {
    render(
      <EvidencePackButton
        pack={{
          downloadPack: () =>
            Promise.resolve({ kind: "file", blob: new Blob(["x"]), filename: "a.zip" }),
        }}
        target={verification}
        save={() => {
          throw new Error("blocked");
        }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Download evidence pack/ }));
    await waitFor(() => {
      expect(screen.getByRole("status").textContent).toBe(
        "The evidence pack could not be downloaded. Nothing was downloaded.",
      );
    });
    expect(screen.getByRole("status").hasAttribute("data-failed")).toBe(true);
  });

  it("C12: the icon, and only failures in the danger tone", async () => {
    render(
      <EvidencePackButton
        pack={{
          downloadPack: () =>
            Promise.resolve({ kind: "file", blob: new Blob(["x"]), filename: "a.zip" }),
        }}
        target={verification}
        save={() => undefined}
      />,
    );
    const button = screen.getByRole("button", { name: /Download evidence pack/ });
    expect(button.querySelector("svg")).not.toBeNull();
    fireEvent.click(button);
    await screen.findByText("Evidence pack downloaded.");
    expect(screen.getByRole("status").hasAttribute("data-failed")).toBe(false);
  });
});

describe("where the button is", () => {
  const verification = (id: string, verdict: string | null): VerificationApi => ({
    getVerification: () =>
      Promise.resolve(
        readVerification(
          {
            verification_id: id,
            state: verdict === null ? "reading" : "done",
            type: "notion.update_page",
            provider: "notion",
            account: null,
            object_id: "1f2e3d4c5b6a",
            since: "2026-12-23T09:00:00.000Z",
            since_by: "caller",
            tier: "lite",
            verdict,
            code: null,
            failed: null,
            counts: {},
            matched_by: verdict === null ? null : "reported",
            duplicate_of: null,
            rechecks_of: null,
            external: null,
            cost: { state: "known", amount_micros: "0" },
            signature: verdict === null ? null : "pending",
            created_at: "2026-12-23T11:59:00.000Z",
            decided_at: verdict === null ? null : "2026-12-23T11:59:02.000Z",
          },
          id,
        ),
      ),
  });
  const pack: PackApi = { downloadPack: () => new Promise(() => undefined) };

  it.each(ORGS)(
    "/v/$verification with a verdict and the pack: the button, in the top actions row",
    async (o) => {
      render(
        <VerificationPage
          api={verification(o.verification, "VERIFIED")}
          id={o.verification}
          pack={pack}
          signWaits={[]}
        />,
      );
      const button = await screen.findByRole("button", { name: /Download evidence pack/ });
      expect(button.closest(".lr-page-header-actions")).not.toBeNull();
    },
  );

  it("/v/<id> without the pack (flag off): no button", async () => {
    const id = ORGS[0].verification;
    render(<VerificationPage api={verification(id, "VERIFIED")} id={id} signWaits={[]} />);
    await screen.findByText(/Verified/);
    expect(screen.queryByRole("button", { name: /Download evidence pack/ })).toBeNull();
  });

  it("/v/<id> still reading: no button", async () => {
    const id = ORGS[0].verification;
    render(<VerificationPage api={verification(id, null)} id={id} pack={pack} signWaits={[]} />);
    await screen.findByText(/Reading the source/);
    expect(screen.queryByRole("button", { name: /Download evidence pack/ })).toBeNull();
  });

  const receipt = (n: 1 | 2) => ({
    schema: "levyrail.public_receipt.v1",
    action_id: `00000000-0000-4000-8000-000000000a0${String(n)}`,
    type: "cms.publish_post",
    snapshot: { hash: String(n).repeat(64) },
    verification: {
      checks: [{ check: "public_url", result: "pass", checked_at: "2026-12-01T00:00:01Z" }],
    },
  });

  it.each([1, 2] as const)(
    "/r/<id> %i with the flag on: the public pack, by public id, no cookie",
    async (n) => {
      vi.stubEnv("VITE_EVIDENCE_PACK", "1");
      const { publicId } = n === 1 ? ORGS[0] : ORGS[1];
      const calls: string[] = [];
      const c = client(
        {
          [`/public/receipts/${publicId}`]: () =>
            new Response(JSON.stringify(receipt(n)), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            }),
          [`/public/receipts/${publicId}/evidence-pack`]: zip,
        },
        calls,
      );
      render(<PublicReceiptPage client={c} publicId={publicId} />);
      const button = await screen.findByRole("button", { name: /Download evidence pack/ });
      // Beside the title, as on /v (C12 8050227041): one header row holds both.
      const row = button.closest(".lr-page-header-row");
      expect(row?.querySelector("h1")?.textContent).toBe("Levyrail receipt");
      fireEvent.click(button);
      await waitFor(() => {
        expect(calls).toContain(`/public/receipts/${publicId}/evidence-pack`);
      });
      expect(calls.some((u) => u.includes(receipt(n).action_id))).toBe(false);
    },
  );

  it("/r/<id> with the flag off: no button, the pack never asked", async () => {
    expect(packDownloadOn()).toBe(false);
    const { publicId } = ORGS[0];
    const calls: string[] = [];
    const c = client(
      {
        [`/public/receipts/${publicId}`]: () =>
          new Response(JSON.stringify(receipt(1)), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
      },
      calls,
    );
    render(<PublicReceiptPage client={c} publicId={publicId} />);
    const h1 = await screen.findByRole("heading", { level: 1, name: "Levyrail receipt" });
    expect(screen.queryByRole("button", { name: /Download evidence pack/ })).toBeNull();
    // With the pack off the title stands alone, and the lead follows it as before.
    expect(h1.parentElement?.tagName).toBe("MAIN");
    expect(h1.nextElementSibling?.className).toBe("public-receipt-lead");
    expect(createPackApi).toBeTypeOf("function");
    expect(calls.filter((u) => u.endsWith("/evidence-pack"))).toEqual([]);
  });
});
