import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiProblem } from "../src/api.js";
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
    for (const expected of [1, 2]) {
      create();
      await waitFor(() => {
        expect(rows()).toHaveLength(expected);
      });
      fireEvent.click(await screen.findByRole("button", { name: "I have copied it" }));
    }
    create();
    expect((await screen.findByRole("alert")).textContent).toMatch(/maximum number of live keys/);
    expect(screen.queryByTestId("new-key")).toBeNull();
    expect(rows()).toHaveLength(2);
  });

  it("revoking needs a separate confirmation and revokes the key that was chosen", async () => {
    const { api, fake } = setup(ORG_B);
    const second = await fake.createApiKey({ kind: "human" });
    render(<ApiKeys api={api} />);
    await screen.findByText("lr_test_bbbbbbbb…");
    const revokeButtons = screen.getAllByRole("button", { name: "Revoke" });
    expect(revokeButtons).toHaveLength(2);
    fireEvent.click(revokeButtons[1] as HTMLElement);
    fireEvent.click(revokeButtons[1] as HTMLElement); // a double click confirms nothing
    expect((await fake.listApiKeys()).data.every((k) => k.revoked_at === null)).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: `Confirm: revoke ${second.prefix}` }));
    await screen.findByText(/^revoked 1 Dec 2026, 10:00 UTC/);
    const stored = (await fake.listApiKeys()).data;
    expect(stored.map((k) => [k.id, k.revoked_at !== null])).toEqual([
      [KEY_B, false],
      [second.id, true],
    ]);
    expect(screen.getAllByRole("button", { name: "Revoke" })).toHaveLength(1);
  });

  it("'Keep the key' revokes nothing", async () => {
    const { api, fake } = setup(ORG_B);
    render(<ApiKeys api={api} />);
    fireEvent.click(await screen.findByRole("button", { name: "Revoke" }));
    fireEvent.click(screen.getByRole("button", { name: "Keep the key" }));
    expect(screen.queryByRole("button", { name: /^Confirm/ })).toBeNull();
    expect((await fake.listApiKeys()).data[0]?.revoked_at).toBeNull();
  });

  it.each([
    ["a network failure", () => new TypeError("network")],
    ["a 502 from a proxy", () => new ApiProblem({ status: 502, code: "unknown" })],
    ["a 2xx that is not JSON", () => new ApiProblem({ status: 201, code: "invalid_response" })],
  ])(
    "after %s the page does not claim the key was not created or not revoked",
    async (_, failure) => {
      const { api, creates } = setup(ORG_B, (real) => ({
        createApiKey: async (body) => {
          await real.createApiKey(body);
          throw failure();
        },
        revokeApiKey: async (id) => {
          await real.revokeApiKey(id);
          throw failure();
        },
      }));
      render(<ApiKeys api={api} />);
      await screen.findByText("lr_test_bbbbbbbb…");
      create();
      expect((await screen.findByRole("alert")).textContent).toMatch(/a key may have been created/);
      expect(document.body.textContent).not.toMatch(/was not created/);
      expect(creates).toHaveLength(1);
      await waitFor(() => {
        expect(rows()).toHaveLength(2);
      });
      fireEvent.click(screen.getAllByRole("button", { name: "Revoke" })[0] as HTMLElement);
      fireEvent.click(screen.getByRole("button", { name: /^Confirm/ }));
      await screen.findByText(/may or may not be revoked/);
      expect(document.body.textContent).not.toMatch(/was not revoked/);
      await screen.findByText(/^revoked 1 Dec 2026/);
    },
  );

  it("a definite refusal says the key was not revoked, with the server's code", async () => {
    const { api } = setup(ORG_B, () => ({
      revokeApiKey: () => Promise.reject(new ApiProblem({ status: 403, code: "csrf_failed" })),
    }));
    render(<ApiKeys api={api} />);
    fireEvent.click(await screen.findByRole("button", { name: "Revoke" }));
    fireEvent.click(screen.getByRole("button", { name: /^Confirm/ }));
    await screen.findByText("The key was not revoked (csrf_failed).");
    expect(await screen.findByRole("button", { name: "Revoke" })).toBeTruthy();
  });

  it("while a new secret is on the screen no other key can be created over it", async () => {
    const { api } = setup();
    render(<ApiKeys api={api} />);
    await screen.findByText("No keys yet.");
    create();
    await screen.findByTestId("new-key");
    const button = screen.getByRole<HTMLButtonElement>("button", { name: "Create key" });
    await waitFor(() => {
      expect(rows()).toHaveLength(1);
    });
    expect(button.disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "I have copied it" }));
    expect(button.disabled).toBe(false);
  });

  it("a list that cannot be loaded shows no rows from before", async () => {
    let fail = false;
    const { api } = setup(ORG_B, (real) => ({
      listApiKeys: () => (fail ? Promise.reject(new TypeError("network")) : real.listApiKeys()),
      revokeApiKey: () => Promise.reject(new ApiProblem({ status: 403, code: "csrf_failed" })),
    }));
    render(<ApiKeys api={api} />);
    fireEvent.click(await screen.findByRole("button", { name: "Revoke" }));
    fail = true;
    fireEvent.click(screen.getByRole("button", { name: /^Confirm/ }));
    await screen.findByText("Could not load the keys.");
    expect(screen.queryAllByRole("row")).toHaveLength(1);
  });

  it("keys beyond the first page of the list are shown too, so a live key can always be revoked", async () => {
    const { api, fake } = setup(ORG_A, (real) => ({
      // The API as it pages: one key per page here.
      listApiKeys: async (cursor = "0") => {
        const all = (await real.listApiKeys()).data;
        const at = Number(cursor);
        return {
          data: all.slice(at, at + 1),
          next_cursor: at + 1 < all.length ? String(at + 1) : null,
        };
      },
    }));
    await fake.createApiKey({ kind: "human" });
    await fake.createApiKey({ kind: "agent", agent_name: "second-agent" });
    render(<ApiKeys api={api} />);
    await screen.findByText("second-agent");
    expect(rows()).toHaveLength(2);
    expect(screen.getAllByRole("button", { name: "Revoke" })).toHaveLength(2);
  });

  it("a refused human key is not explained with the agent-name rule (C6 note on #393)", async () => {
    const { api, creates } = setup(ORG_A, () => ({
      createApiKey: (body) => {
        creates.push(body);
        return Promise.reject(new ApiProblem({ status: 400, code: "validation_failed" }));
      },
    }));
    render(<ApiKeys api={api} />);
    await screen.findByText("No keys yet.");
    fireEvent.change(screen.getByLabelText("Kind"), { target: { value: "human" } });
    create();
    const alert = (await screen.findByRole("alert")).textContent;
    expect(creates).toEqual([{ kind: "human" }]);
    expect(alert).toMatch(/human key was not created/i);
    expect(alert).not.toMatch(/agent name/i);
  });
});
