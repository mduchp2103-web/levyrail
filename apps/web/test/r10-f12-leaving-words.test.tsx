// R10-F12 (C12, round 3 R10, rows 29, 31 and 34): where something leaves the workspace or cannot
// be undone, the screen now says so before the press:
// - "Make public" says what the public page shows and that saved copies stay;
// - a private evidence pack (an action's or a verification's) says it holds private details; the
//   public pack, on the public page, does not;
// - the key revoke question says it cannot be undone.
// New sentences only: the words already there are kept. Two workspaces.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiKeys } from "../src/ApiKeys.js";
import { EvidencePackButton } from "../src/EvidencePackButton.js";
import { createFakeAccountApi } from "../src/fake-account.js";
import { PublicLink } from "../src/PublicLink.js";
import { twoAccounts } from "./fixtures-account.js";
import { ORG_A, ORG_B } from "./fixtures.js";

afterEach(cleanup);

const SHOWS =
  "Anyone with the link sees what kind of action it was, the public host it ran on (when it has one), when it finished, and the checks that passed, with Levyrail's signature. Never its content, amounts, cost, policy or who approved it. It stays public until you withdraw it; a copy someone already saved stays as it is.";
const PRIVATE_PACK =
  "The pack holds this receipt's private details, not only what a public link shows. Send it only to someone who may see them.";
const never = { downloadPack: () => new Promise<never>(() => undefined) };

describe.each([
  ["a", ORG_A, "00000000-0000-4000-8000-0000000000a1"],
  ["b", ORG_B, "00000000-0000-4000-8000-0000000000b1"],
])("org %s", (_n, org, action) => {
  it("Make public says what the public page shows, before the tap", () => {
    render(
      <PublicLink actionId={action} api={{ setPublication: () => new Promise(() => undefined) }} />,
    );
    expect(screen.getByText(SHOWS)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Make public" })).toBeTruthy();
  });

  it.each([
    ["action", { kind: "action", id: action }, true],
    ["verification", { kind: "verification", id: action }, true],
    ["public", { kind: "public", publicId: "pub" }, false],
  ] as const)("the %s pack: the private-details line is %s", (_k, target, shown) => {
    render(<EvidencePackButton pack={never} target={target} />);
    expect(screen.queryByText(PRIVATE_PACK) !== null).toBe(shown);
  });

  it("the revoke question says it cannot be undone", async () => {
    const fake = createFakeAccountApi(twoAccounts());
    fake.signInAs(org);
    render(<ApiKeys api={fake} />);
    await screen.findByRole("button", { name: "Create key" });
    fireEvent.change(screen.getByLabelText("Agent name"), { target: { value: `agent-${_n}` } });
    fireEvent.click(screen.getByRole("button", { name: "Create key" }));
    await screen.findByTestId("new-key");
    const revoke = (await screen.findAllByRole("button", { name: /^Revoke/ }))[0];
    if (revoke === undefined) throw new Error("no Revoke button");
    fireEvent.click(revoke);
    const q = await screen.findByRole("alertdialog", { name: "Confirm revoke" });
    expect(q.textContent).toContain(
      "Requests with this key are refused at once, and the actions it proposed that have not started are cancelled. Check the Actions list afterwards. This cannot be undone.",
    );
  });
});
