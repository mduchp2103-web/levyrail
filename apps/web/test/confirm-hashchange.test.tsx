import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createApiClient } from "../src/api.js";
import { ConfirmRoute } from "../src/ConfirmPage.js";

/**
 * A second `/confirm` link opened in the same tab changes only the fragment (C10, levyrail-ops #5
 * 8078293231): the page must take the new token, clean the address and show the new receipt, and
 * nothing of the first one may stay on screen.
 */
const FIRST = "k9Qz-_Ab3xT0mN7pR2sVwY";
const SECOND = "Zp0_-Hq8LdE5cGuJ1fXnMa";
const VIEW = "/public/confirmations/view";
const CONFIRM = "/public/confirmations/confirm";
const UNUSABLE =
  "This link has been used or is no longer valid. Your agency can show you the receipt, or send a new link.";

afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
});

const view = (agency: string) => ({
  type: "cms.publish_post",
  verdict: "VERIFIED",
  checks: [{ check: "public_url", result: "pass", checked_at: "2026-12-20T10:00:00.000Z" }],
  signature_status: "signed",
  agency_display_name: agency,
  client_confirmed_version: null,
});

/** Answers each view by the token in its body; every request is kept. */
function client(byToken: Record<string, string>, asked: string[]) {
  return createApiClient(
    (url, init) => {
      const u = url instanceof Request ? url.url : url.toString();
      const body = typeof init?.body === "string" ? init.body : "{}";
      const token = (JSON.parse(body) as { token?: string }).token ?? "";
      asked.push(`${u} ${token}`);
      const agency = byToken[token];
      if (u === CONFIRM && agency !== undefined)
        return Promise.resolve(
          new Response(
            JSON.stringify({
              as: "client",
              withdrawn: false,
              confirmed_at: "2026-12-25T10:00:00.000Z",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      return Promise.resolve(
        u === VIEW && agency !== undefined
          ? new Response(JSON.stringify(view(agency)), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            })
          : new Response("{}", { status: 404, headers: { "Content-Type": "application/json" } }),
      );
    },
    () => "",
  );
}

/** What the browser does when a link differs from the address only in its fragment. */
function openInSameTab(fragment: string) {
  act(() => {
    window.history.replaceState(null, "", `/confirm${fragment}`);
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  });
}

describe("/confirm: a second link in the same tab", () => {
  it("takes the new token, cleans the address and shows only the new receipt", async () => {
    window.history.replaceState(null, "", `/confirm#${FIRST}`);
    const asked: string[] = [];
    render(
      <ConfirmRoute
        client={client({ [FIRST]: "North Agency", [SECOND]: "South Agency" }, asked)}
      />,
    );
    await screen.findByText("North Agency asks you to confirm this receipt.");

    openInSameTab(`#${SECOND}`);
    expect(window.location.hash).toBe("");
    expect(window.location.href).not.toContain(SECOND);
    await screen.findByText("South Agency asks you to confirm this receipt.");
    expect(screen.queryByText(/North Agency/)).toBeNull();
    expect(asked).toEqual([`${VIEW} ${FIRST}`, `${VIEW} ${SECOND}`]);
  });

  it("a receipt confirmed in this tab leaves nothing on the next one: no 'Confirmed.' line, its own button", async () => {
    window.history.replaceState(null, "", `/confirm#${FIRST}`);
    const asked: string[] = [];
    render(
      <ConfirmRoute
        client={client({ [FIRST]: "North Agency", [SECOND]: "South Agency" }, asked)}
      />,
    );
    await screen.findByText("North Agency asks you to confirm this receipt.");
    fireEvent.click(screen.getByRole("button", { name: "Confirm as the client" }));
    await screen.findByText(/^Confirmed\./);

    openInSameTab(`#${SECOND}`);
    await screen.findByText("South Agency asks you to confirm this receipt.");
    expect(screen.queryByText(/^Confirmed\./)).toBeNull();
    expect(screen.getByRole("button", { name: "Confirm as the client" })).toBeTruthy();
    expect(asked).toEqual([`${VIEW} ${FIRST}`, `${CONFIRM} ${FIRST}`, `${VIEW} ${SECOND}`]);
  });

  it("a second link that holds no token shows the unusable line, not the first receipt, and asks nothing", async () => {
    window.history.replaceState(null, "", `/confirm#${FIRST}`);
    const asked: string[] = [];
    render(<ConfirmRoute client={client({ [FIRST]: "North Agency" }, asked)} />);
    await screen.findByText("North Agency asks you to confirm this receipt.");

    openInSameTab("#not a token!");
    expect(window.location.hash).toBe("");
    await screen.findByText(UNUSABLE);
    expect(screen.queryByText(/North Agency/)).toBeNull();
    expect(asked).toEqual([`${VIEW} ${FIRST}`]);
  });

  it("a hash change to nothing keeps the receipt and asks nothing again", async () => {
    window.history.replaceState(null, "", `/confirm#${FIRST}`);
    const asked: string[] = [];
    render(<ConfirmRoute client={client({ [FIRST]: "North Agency" }, asked)} />);
    await screen.findByText("North Agency asks you to confirm this receipt.");

    openInSameTab("");
    await waitFor(() => {
      expect(asked).toHaveLength(1);
    });
    expect(screen.getByText("North Agency asks you to confirm this receipt.")).toBeTruthy();
  });

  it("once the page has gone, a later fragment is left alone (the listener is removed)", async () => {
    window.history.replaceState(null, "", `/confirm#${FIRST}`);
    const asked: string[] = [];
    const { unmount } = render(
      <ConfirmRoute client={client({ [FIRST]: "North Agency" }, asked)} />,
    );
    await screen.findByText("North Agency asks you to confirm this receipt.");
    unmount();

    openInSameTab(`#${SECOND}`);
    expect(window.location.hash).toBe(`#${SECOND}`);
    expect(asked).toEqual([`${VIEW} ${FIRST}`]);
  });
});
