// A read or a press whose answer lands after the page has gone (C5's scan, ops #5 8068125519): the
// revoke question's link count on Connectors, and the confirm and withdraw presses on /confirm.
// Each answer is held until the page is unmounted and `window` is removed, then settles with
// success or failure (for /confirm, whose client never rejects, the outcome "unknown"). No
// unhandled rejection may follow (React reads `window.event` when a state is set). Two tenants
// (rule 16): two connector accounts of orgs A and B, two agencies' links.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConfirmLinkApi, ConfirmationView, LinkOutcome } from "../src/confirm-link.js";
import { ConfirmPage } from "../src/ConfirmPage.js";
import { forgetConnectResult, type ConnectorAccount } from "../src/connectors.js";
import { Connectors, type ConnectorsApi } from "../src/Connectors.js";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  forgetConnectResult();
});

type How = "fails" | "succeeds";

/** A promise held until `settle`; then the value, or a rejection. */
function held() {
  let settle: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    settle = resolve;
  });
  const later = <T,>(how: How, value: T): Promise<T> =>
    gate.then(() => (how === "fails" ? Promise.reject(new Error("network")) : value));
  return {
    later,
    settle: () => {
      settle();
    },
  };
}

/** Renders, does `open` (which starts the held call), unmounts, removes `window`, settles. */
async function goneThenSettled(page: ReactElement, open: () => Promise<void>, settle: () => void) {
  const caught: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    caught.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    render(page);
    await open();
    // The page's own focus effects (the open question takes the focus) run while it is still there,
    // so that only the held answer is left to land after it has gone.
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
    cleanup();
    vi.stubGlobal("window", undefined);
    settle();
    for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
  } finally {
    vi.unstubAllGlobals();
    process.off("unhandledRejection", onUnhandled);
  }
  return caught;
}

const ACCOUNTS = [
  { org: "A", id: "00000000-0000-4000-8000-0000000000a1", label: "Notion A" },
  { org: "B", id: "00000000-0000-4000-8000-0000000000b1", label: "Notion B" },
] as const;
const account = (id: string, label: string): ConnectorAccount => ({
  id,
  provider: "notion",
  label,
  host: null,
  created_at: "2026-12-01T10:00:00Z",
  revoked_at: null,
});

describe.each(ACCOUNTS)(
  "Connectors, org $org: the revoke question's link count",
  ({ id, label }) => {
    it.each(["succeeds", "fails"] as const)("lands after the page is gone (%s)", async (how) => {
      const h = held();
      const api: ConnectorsApi = {
        listConnectorAccounts: () => Promise.resolve({ data: [account(id, label)], more: false }),
        revokeConnectorAccount: () => Promise.reject(new Error("not used")),
        countPublicLinks: () => h.later(how, 3),
        revokeAndWithdrawLinks: () => Promise.reject(new Error("not used")),
        startNotionConnect: () => Promise.reject(new Error("not used")),
        startWooCommerceConnect: () => Promise.reject(new Error("not used")),
      };
      const caught = await goneThenSettled(
        <Connectors api={api} owner={{}} />,
        async () => {
          fireEvent.click(await screen.findByRole("button", { name: `Revoke ${label}` }));
        },
        h.settle,
      );
      expect(caught).toEqual([]);
    });
  },
);

const AGENCIES = [
  { token: "AAAAAAAAAAAAAAAAAAAAAA", name: "North Agency", confirmed: null },
  { token: "BBBBBBBBBBBBBBBBBBBBBw", name: "South Studio", confirmed: 2 },
] as const;

describe.each(AGENCIES)("/confirm, $name: the press's answer", ({ token, name, confirmed }) => {
  it.each(["succeeds", "fails"] as const)("lands after the page is gone (%s)", async (how) => {
    const h = held();
    const view: ConfirmationView = {
      type: "cms.publish_post",
      verdict: "VERIFIED",
      checks: [{ check: "title", result: "pass", checked_at: "2026-12-20T10:00:00.000Z" }],
      signature_status: "signed",
      agency_display_name: name,
      client_confirmed_version: confirmed,
    };
    const outcome = {
      kind: "ok",
      value: {
        as: "client",
        withdrawn: confirmed !== null,
        confirmed_at: "2026-12-25T10:00:00.000Z",
      },
    } as LinkOutcome<never>;
    const api: ConfirmLinkApi = {
      view: () => Promise.resolve({ kind: "ok", value: view }),
      // `confirm` never rejects (confirm-link.ts): a failure is an outcome, here "unknown".
      confirm: () => h.later("succeeds", how === "succeeds" ? outcome : { kind: "unknown" }),
    };
    const caught = await goneThenSettled(
      <ConfirmPage api={api} token={token} />,
      async () => {
        if (confirmed === null) {
          fireEvent.click(await screen.findByRole("button", { name: /Confirm as the client/ }));
        } else {
          fireEvent.click(await screen.findByRole("button", { name: /Withdraw the confirmation/ }));
          fireEvent.click(screen.getByRole("button", { name: /^Withdraw$/ }));
        }
      },
      h.settle,
    );
    expect(caught).toEqual([]);
  });
});
