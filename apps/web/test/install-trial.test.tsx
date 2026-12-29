// F7-3 / ADR-005 §10: the install button makes a TRIAL agent key (it stops working after 24 hours),
// says so on the page, and still counts toward the key limit. Two workspaces: each one's press
// makes a key in its own workspace only.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeAccountApi } from "../src/fake-account.js";
import { Install } from "../src/Install.js";
import { twoAccounts } from "./fixtures-account.js";
import { ORG_A, ORG_B } from "./fixtures.js";

const ENDPOINT = "https://mcp.example.com/mcp";
afterEach(cleanup);

function setup(orgId: string) {
  const fake = createFakeAccountApi(twoAccounts(), { maxKeys: 5 });
  fake.signInAs(orgId);
  const creates: unknown[] = [];
  const api = {
    createApiKey: (body: Parameters<typeof fake.createApiKey>[0]) => {
      creates.push(body);
      return fake.createApiKey(body);
    },
  };
  return { creates, api };
}

describe("the install prompt makes a trial key (ADR-005 §10)", () => {
  it.each([ORG_A, ORG_B])(
    "workspace %s: one press sends trial: true on an agent key",
    async (org) => {
      const { api, creates } = setup(org);
      render(<Install api={api} endpoint={ENDPOINT} copy={() => Promise.resolve()} />);
      fireEvent.click(screen.getByRole("button", { name: "Copy install prompt" }));
      await screen.findByText(/The install prompt is on your clipboard/);
      expect(creates).toHaveLength(1);
      expect(creates[0]).toMatchObject({ kind: "agent", trial: true });
    },
  );

  it("the page says the key stops working after 24 hours, and the revoke advice stays", () => {
    const { api } = setup(ORG_A);
    render(<Install api={api} endpoint={ENDPOINT} copy={() => Promise.resolve()} />);
    expect(document.body.textContent).toMatch(/stops working 24 hours after you press the button/i);
    expect(document.body.textContent).toMatch(/revoke it on the API keys page/i);
    // C9's words: what to do after the 24 hours.
    expect(document.body.textContent).toMatch(
      /To keep using Levyrail after that, make an agent key on the API keys page and use it in your agent's settings in place of this one\./,
    );
  });
});
