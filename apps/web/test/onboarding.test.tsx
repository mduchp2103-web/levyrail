import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFakeAccountApi } from "../src/fake-account.js";
import { createFakeApi, type FakeOrg } from "../src/fake-api.js";
import { Onboarding } from "../src/Onboarding.js";
import { twoAccounts } from "./fixtures-account.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, USER_A, USER_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);
beforeEach(() => {
  window.localStorage.clear();
});

/** Org A with no action yet; org B keeps its own action, which A must never see. */
function setup(orgId = ORG_A) {
  const orgs: FakeOrg[] = twoOrgs().map((o) =>
    o.session.org.id === ORG_A ? { ...o, actions: [] } : o,
  );
  const actions = createFakeApi(orgs);
  const account = createFakeAccountApi(twoAccounts());
  actions.signInAs(orgId);
  account.signInAs(orgId);
  const creates: unknown[] = [];
  let time = new Date("2026-12-01T10:00:00Z");
  const api = {
    listActions: (q?: Parameters<typeof actions.listActions>[0]) => actions.listActions(q),
    createApiKey: (body: Parameters<typeof account.createApiKey>[0]) => {
      creates.push(body);
      return account.createApiKey(body);
    },
  };
  return {
    api,
    account,
    creates,
    now: () => time,
    pass: (seconds: number) => {
      time = new Date(time.getTime() + seconds * 1000);
    },
    orgs,
  };
}
const clock = () => screen.getByTestId("clock").textContent;
const page = (s: ReturnType<typeof setup>, userId = USER_A, api = s.api) => (
  <Onboarding api={api} userId={userId} workspace="Sample workspace" now={s.now} pollMs={5} />
);

describe("onboarding: sample workspace → agent key → first proposed action (BETA_SCOPE §1.4)", () => {
  it("creates one agent key for sample-agent and shows its secret once, in memory only", async () => {
    const s = setup();
    render(page(s));
    fireEvent.click(screen.getByRole("button", { name: "Create the key for sample-agent" }));
    const shown = (await screen.findByTestId("new-key")).textContent;
    expect(shown).toMatch(/^export LEVYRAIL_API_KEY='lr_test_[0-9a-z]{8}_.{43}'$/);
    expect(s.creates).toEqual([{ kind: "agent", agent_name: "sample-agent" }]);
    expect(screen.queryByRole("button", { name: /Create the key/ })).toBeNull();
    const stored = Array.from({ length: window.localStorage.length }, (_, i) =>
      window.localStorage.getItem(window.localStorage.key(i) ?? ""),
    ).join(" ");
    expect(stored).not.toContain("lr_test_");
    expect(window.sessionStorage.length).toBe(0);
  });

  it("the script reads the key from the environment and carries no tenant id and no secret", async () => {
    const s = setup();
    render(page(s));
    fireEvent.click(screen.getByRole("button", { name: "Create the key for sample-agent" }));
    await screen.findByTestId("new-key");
    const script = screen.getByTestId("script").textContent;
    expect(script).toContain('-H "Authorization: Bearer $LEVYRAIL_API_KEY"');
    expect(script).toContain("/v1/actions");
    expect(script).toContain('"estimate":{"amount_micros":"0","currency":"USD"}');
    expect(script).not.toMatch(/lr_test_|org_id|client_id|agent_id/);
    expect(script).not.toContain(ORG_A);
  });

  it("a key whose create answer is lost is not created again automatically", async () => {
    const s = setup();
    const api = {
      ...s.api,
      createApiKey: async (body: Parameters<typeof s.api.createApiKey>[0]) => {
        await s.api.createApiKey(body);
        throw new TypeError("network");
      },
    };
    render(page(s, USER_A, api));
    fireEvent.click(screen.getByRole("button", { name: "Create the key for sample-agent" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/a key may have been created/);
    expect(s.creates).toHaveLength(1);
    expect(screen.queryByTestId("new-key")).toBeNull();
  });

  it("waits for the org's own first action; another org's action does not count", async () => {
    const s = setup();
    render(page(s));
    await new Promise((r) => setTimeout(r, 30)); // several polls: org B has an action, org A none
    expect(screen.getByRole("status").textContent).toBe("Waiting for your first action…");
    expect(document.body.innerHTML).not.toContain(ACTION_B1);
  });

  it("stops the clock at the first proposed action and links to it", async () => {
    const s = setup();
    const own = twoOrgs()[0]?.actions[0];
    let arrived = false;
    const api = {
      ...s.api,
      listActions: () =>
        Promise.resolve({ data: arrived && own ? [own.status] : [], next_cursor: null }),
    };
    render(page(s, USER_A, api));
    expect(clock()).toBe("0:00 since you started. Goal: a first proposed action within 10:00.");
    s.pass(272);
    arrived = true;
    const link = await screen.findByRole("link", { name: "Review and approve it" });
    expect(link.getAttribute("href")).toBe(`/actions/${ACTION_A1}`);
    expect(clock()).toBe("First action proposed after 4:32, within the ten-minute goal.");
    s.pass(600);
    await new Promise((r) => setTimeout(r, 20));
    expect(clock()).toBe("First action proposed after 4:32, within the ten-minute goal.");
  });

  it("over ten minutes the clock says the time without claiming the goal", async () => {
    const s = setup(ORG_B);
    window.localStorage.setItem(`levyrail.onboarding.started.${USER_B}`, "2026-12-01T09:45:00Z");
    render(page(s, USER_B));
    await waitFor(() => {
      expect(clock()).toBe("First action proposed after 15:00.");
    });
  });

  it("the clock starts at the user's first visit and survives a reload; each user has their own", async () => {
    const s = setup();
    render(page(s));
    await waitFor(() => {
      expect(window.localStorage.getItem(`levyrail.onboarding.started.${USER_A}`)).toBe(
        "2026-12-01T10:00:00.000Z",
      );
    });
    cleanup();
    s.pass(90);
    render(page(s));
    expect(clock()).toMatch(/^1:30 since you started/);
    cleanup();
    render(page(s, "another-user"));
    expect(clock()).toMatch(/^0:00 since you started/);
  });
});
