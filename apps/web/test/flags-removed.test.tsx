// The client's link page, the evidence pack download and the policy templates ship with the
// dashboard: no build flag hides them (coordinator, levyrail-ops #5 8081071564). Each case runs
// with the old flag unset, as a build that never heard of it, and with two workspaces where the
// surface reads one.
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createApiClient } from "../src/api.js";
import { titleOf } from "../src/page-title.js";
import { PolicyTabs } from "../src/PolicyTabs.js";
import { PublicReceiptPage } from "../src/PublicReceipt.js";
import { CONFIRM_TITLE, Root } from "../src/Root.js";

afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
  document.title = "Levyrail";
});

const OLD_FLAGS = ["VITE_CONFIRMATIONS", "VITE_EVIDENCE_PACK", "VITE_POLICY_TEMPLATES"] as const;

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });

function client(answers: Record<string, () => Response>, asked: string[]) {
  return createApiClient(
    (url) => {
      const u = url instanceof Request ? url.url : url.toString();
      asked.push(u);
      const answer = answers[u];
      return answer ? Promise.resolve(answer()) : new Promise<Response>(() => undefined);
    },
    () => "",
  );
}

describe("no build flag hides them", () => {
  it("the old flags are unset in this run", () => {
    for (const f of OLD_FLAGS) expect(import.meta.env[f], f).toBeUndefined();
  });

  it.each([
    ["North Agency", "k9Qz-_Ab3xT0mN7pR2sVwY"],
    ["South Agency", "Zp0_-Hq8LdE5cGuJ1fXnMa"],
  ])("/confirm for %s: Root mounts the page and asks its view", async (agency, token) => {
    window.history.replaceState(null, "", `/confirm#${token}`);
    const asked: string[] = [];
    render(
      <Root
        client={client(
          {
            "/public/confirmations/view": () =>
              json({
                type: "cms.publish_post",
                verdict: "VERIFIED",
                checks: [
                  { check: "public_url", result: "pass", checked_at: "2026-12-20T10:00:00.000Z" },
                ],
                signature_status: "signed",
                agency_display_name: agency,
                client_confirmed_version: null,
              }),
          },
          asked,
        )}
        humanCheck={() => Promise.reject(new Error("not used"))}
        publicPages={{ publicMetrics: false, planReservations: false }}
      />,
    );
    await screen.findByText(`${agency} asks you to confirm this receipt.`);
    expect(document.title).toBe(CONFIRM_TITLE);
    expect(asked).toEqual(["/public/confirmations/view"]);
  });

  it.each([
    ["AAAAAAAAAAAAAAAAAAAAAA", 1],
    ["BBBBBBBBBBBBBBBBBBBBBA", 2],
  ] as const)("/r/%s: the evidence pack button is there", async (publicId, n) => {
    const asked: string[] = [];
    render(
      <PublicReceiptPage
        client={client(
          {
            [`/public/receipts/${publicId}`]: () =>
              json({
                schema: "levyrail.public_receipt.v1",
                action_id: `00000000-0000-4000-8000-000000000a0${String(n)}`,
                type: "cms.publish_post",
                snapshot: { hash: String(n).repeat(64) },
                verification: {
                  checks: [
                    { check: "public_url", result: "pass", checked_at: "2026-12-01T00:00:01Z" },
                  ],
                },
              }),
          },
          asked,
        )}
        publicId={publicId}
      />,
    );
    expect(await screen.findByRole("button", { name: /Download evidence pack/ })).toBeTruthy();
    await waitFor(() => {
      expect(asked).toEqual([`/public/receipts/${publicId}`]);
    });
  });

  it("Policies: the Templates tab is there, and its page has its title", () => {
    window.history.replaceState(null, "", "/policies");
    render(<PolicyTabs />);
    const nav = screen.getByRole("navigation", { name: "Policies" });
    expect(Array.from(nav.querySelectorAll("a"), (a) => a.textContent)).toEqual([
      "Policy",
      "Preview",
      "Templates",
    ]);
    expect(titleOf("/policies/templates")).toBe("Policy templates · Policies · Levyrail");
  });
});
