// Walk 11, finding 3: a filter on Activity changed the list without a word to a screen reader, and
// nothing said that the field wants a full action name. C9's words (8035440440, 8036056705):
// - status: "1 action", "12 actions"; while Load more is offered, "12 actions so far. Load more
//   shows the rest."; nothing found, "No actions named <type> in this view." in any view;
// - hint: "Type the full action name, such as <a type on the page>.", or with none on the page,
//   "Type the full action name."
// Two workspaces.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Activity } from "../src/Activity.js";
import { createFakeApi } from "../src/fake-api.js";
import { ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  window.history.replaceState(null, "", "/");
});

function open(org: string, more: boolean) {
  vi.stubEnv("VITE_ACTIVITY", "1");
  window.history.replaceState(null, "", "/activity");
  const fake = createFakeApi(twoOrgs());
  fake.signInAs(org);
  const api = more
    ? {
        ...fake,
        listActions: async (q?: Parameters<typeof fake.listActions>[0]) => ({
          ...(await fake.listActions(q)),
          next_cursor: "more",
        }),
      }
    : fake;
  render(<Activity api={api} />);
}
const filterBy = (type: string) => {
  fireEvent.change(screen.getByLabelText("Action type"), { target: { value: type } });
  fireEvent.click(screen.getByRole("button", { name: "Filter" }));
};
const status = () => screen.getByRole("status").textContent;

describe.each([ORG_A, ORG_B])("Activity in workspace %s", (org) => {
  it("the status says how many actions the filter found, or none", async () => {
    open(org, false);
    await screen.findAllByRole("row");
    expect(status()).toBe("");
    const type = (await screen.findByLabelText<HTMLInputElement>("Action type")).placeholder;
    filterBy(type);
    await waitFor(() => {
      expect(status()).toMatch(/^\d+ actions?$/);
    });
    filterBy("http");
    await waitFor(() => {
      expect(status()).toBe("No actions named http in this view.");
    });
  });

  it("while Load more is offered, the count is 'so far'", async () => {
    open(org, true);
    await screen.findAllByRole("row");
    filterBy((await screen.findByLabelText<HTMLInputElement>("Action type")).placeholder);
    await waitFor(() => {
      expect(status()).toMatch(/^\d+ actions? so far\. Load more shows the rest\.$/);
    });
  });

  it("the field is described by a hint that names a type on the page", async () => {
    open(org, false);
    await screen.findAllByRole("row");
    const field = screen.getByLabelText<HTMLInputElement>("Action type");
    const hint = document.getElementById(field.getAttribute("aria-describedby") ?? "");
    expect(hint?.textContent).toBe(`Type the full action name, such as ${field.placeholder}.`);
  });

  it("with no action on the page, the hint gives no example", async () => {
    vi.stubEnv("VITE_ACTIVITY", "1");
    window.history.replaceState(null, "", "/activity");
    const fake = createFakeApi(twoOrgs());
    fake.signInAs(org);
    render(
      <Activity
        api={{ ...fake, listActions: () => Promise.resolve({ data: [], next_cursor: null }) }}
      />,
    );
    const field = await screen.findByLabelText<HTMLInputElement>("Action type");
    await waitFor(() => {
      expect(
        document.getElementById(field.getAttribute("aria-describedby") ?? "")?.textContent,
      ).toBe("Type the full action name.");
    });
  });
});
