import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiKeys } from "../src/ApiKeys.js";
import { createFakeAccountApi, type FakeAccountApi } from "../src/fake-account.js";
import { KEY_B, twoAccounts } from "./fixtures-account.js";
import { ORG_A, ORG_B } from "./fixtures.js";

afterEach(cleanup);

function setup(
  orgId = ORG_A,
  change: (api: FakeAccountApi) => Partial<FakeAccountApi> = () => ({}),
) {
  const fake = createFakeAccountApi(twoAccounts(), { maxKeys: 2 });
  fake.signInAs(orgId);
  const creates: unknown[] = [];
  const api: FakeAccountApi = {
    ...fake,
    createApiKey: (body) => {
      creates.push(body);
      return fake.createApiKey(body);
    },
  };
  return { fake, creates, api: { ...api, ...change(api) } };
}
const create = () => {
  fireEvent.click(screen.getByRole("button", { name: "Create key" }));
};
const rows = () => screen.getAllByRole("row").slice(1);

describe("API keys (ADR-005 §2.9)", () => {
  it("lists the keys of the signed-in org only, without any secret", async () => {
    const { api } = setup(ORG_B);
    render(<ApiKeys api={api} />);
    await screen.findByText("lr_test_bbbbbbbb…");
    expect(rows()).toHaveLength(1);
    expect(rows()[0]?.textContent).toContain("sample-agent");
    cleanup();
    render(<ApiKeys api={setup(ORG_A).api} />);
    await screen.findByText("No keys yet.");
    expect(document.body.innerHTML).not.toContain("bbbbbbbb");
  });

  it("a new agent key is sent once with the agent name, and its secret is shown once", async () => {
    const { api, creates } = setup();
    render(<ApiKeys api={api} />);
    await screen.findByText("No keys yet.");
    fireEvent.change(screen.getByLabelText("Agent name"), { target: { value: " my-agent " } });
    create();
    const secret = (await screen.findByTestId("new-key")).textContent;
    expect(secret).toMatch(/^lr_test_[0-9a-z]{8}_.{43}$/);
    expect(creates).toEqual([{ kind: "agent", agent_name: "my-agent" }]);
    await waitFor(() => {
      expect(rows()).toHaveLength(1);
    });
    expect(rows()[0]?.textContent).not.toContain(secret.slice(-43));
    fireEvent.click(screen.getByRole("button", { name: "I have copied it" }));
    expect(document.body.innerHTML).not.toContain(secret.slice(-43));
    expect(rows()).toHaveLength(1);
  });

  it("the secret is never written to browser storage", async () => {
    const { api } = setup();
    render(<ApiKeys api={api} />);
    await screen.findByText("No keys yet.");
    fireEvent.change(screen.getByLabelText("Kind"), { target: { value: "human" } });
    expect(screen.queryByLabelText("Agent name")).toBeNull();
    create();
    await screen.findByTestId("new-key");
    expect(window.localStorage.length + window.sessionStorage.length).toBe(0);
    expect(document.cookie).toBe("");
  });

  it("a create whose answer is lost is not sent again; the user is told to check the list", async () => {
    const { api, creates } = setup(ORG_A, (real) => ({
      createApiKey: async (body) => {
        await real.createApiKey(body);
        throw new TypeError("network");
      },
    }));
    render(<ApiKeys api={api} />);
    await screen.findByText("No keys yet.");
    create();
    expect((await screen.findByRole("alert")).textContent).toMatch(/a key may have been created/);
    expect(creates).toHaveLength(1);
    expect(screen.queryByTestId("new-key")).toBeNull();
    await waitFor(() => {
      expect(rows()).toHaveLength(1);
    });
  });

  it("at the key limit the refusal is explained and nothing is shown as created", async () => {
    const { api } = setup();
    render(<ApiKeys api={api} />);
    await screen.findByText("No keys yet.");
    create();
    await screen.findByTestId("new-key");
    create();
    await waitFor(() => {
      expect(rows()).toHaveLength(2);
    });
    create();
    expect((await screen.findByRole("alert")).textContent).toMatch(/maximum number of live keys/);
    expect(screen.queryByTestId("new-key")).toBeNull();
    expect(rows()).toHaveLength(2);
  });

  it("revoking takes two clicks and then shows what the server stored", async () => {
    const { api, fake } = setup(ORG_B);
    render(<ApiKeys api={api} />);
    fireEvent.click(await screen.findByRole("button", { name: "Revoke" }));
    expect((await fake.listApiKeys()).data[0]?.revoked_at).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Confirm: revoke lr_test_bbbbbbbb" }));
    await screen.findByText(/^revoked 2026-12-01T10:00:00/);
    expect((await fake.listApiKeys()).data[0]?.id).toBe(KEY_B);
    expect(screen.queryByRole("button", { name: "Revoke" })).toBeNull();
  });

  it("a failed revoke says so and shows the key still live", async () => {
    const { api } = setup(ORG_B, () => ({
      revokeApiKey: () => Promise.reject(new TypeError("network")),
    }));
    render(<ApiKeys api={api} />);
    fireEvent.click(await screen.findByRole("button", { name: "Revoke" }));
    fireEvent.click(screen.getByRole("button", { name: /^Confirm/ }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/could not be revoked/);
    expect(await screen.findByRole("button", { name: "Revoke" })).toBeTruthy();
  });
});
