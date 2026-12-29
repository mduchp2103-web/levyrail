// After a refused publish (`409 not_publishable`, which #2240 gives a connector-only receipt), the
// public link offers "Make public" only, never "Withdraw", even after an earlier withdrawal
// (C2 8053289849, C5 8053411159). Two orgs, two actions.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiProblem } from "../src/api.js";
import type { Publication } from "../src/publication.js";
import { PublicLink } from "../src/PublicLink.js";
import { ACTION_A1, ACTION_B1 } from "./fixtures.js";

afterEach(cleanup);

const AT = "2026-12-25T10:00:00.000Z";
const NOT_PUBLISHABLE = new ApiProblem({ status: 409, code: "not_publishable" });
const answer = (actionId: string, publicId: string | null): Publication => ({
  action_id: actionId,
  public: publicId !== null,
  public_id: publicId,
  occurred_at: AT,
});
const click = async (name: string) => {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name }));
    await Promise.resolve();
  });
};

describe.each([
  { actionId: ACTION_A1, publicId: "AAAAAAAAAAAAAAAAAAAAAA" },
  { actionId: ACTION_B1, publicId: "BBBBBBBBBBBBBBBBBBBBBw" },
])("action $actionId", ({ actionId, publicId }) => {
  it("a refused first publish: Make public only, no Withdraw, no link", async () => {
    render(
      <PublicLink
        api={{ setPublication: () => Promise.reject(NOT_PUBLISHABLE) }}
        actionId={actionId}
      />,
    );
    await click("Make public");
    await screen.findByRole("alert");
    expect(screen.getByRole("button", { name: "Make public" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Withdraw/ })).toBeNull();
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("public, withdrawn, then refused: still Make public only", async () => {
    const answers = [
      () => Promise.resolve(answer(actionId, publicId)),
      () => Promise.resolve(answer(actionId, null)),
      () => Promise.reject(NOT_PUBLISHABLE),
    ];
    render(
      <PublicLink
        api={{ setPublication: () => (answers.shift() ?? (() => Promise.reject(new Error())))() }}
        actionId={actionId}
      />,
    );
    await click("Make public");
    await screen.findByRole("link");
    await click("Withdraw the public link");
    await click("Make public");
    await screen.findByRole("alert");
    expect(screen.getByRole("button", { name: "Make public" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Withdraw/ })).toBeNull();
    expect(screen.queryByRole("link")).toBeNull();
  });
});
