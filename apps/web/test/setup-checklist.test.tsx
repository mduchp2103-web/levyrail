import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFakeAccountApi } from "../src/fake-account.js";
import type { ActionStatus } from "../src/levyrail-api.js";
import type { ChatIdentity } from "../src/notifications.js";
import { Onboarding } from "../src/Onboarding.js";
import type { ActionList } from "../src/planned.js";
import type { PolicyVersion } from "../src/policy.js";
import { type SetupApi, SetupChecklist } from "../src/SetupChecklist.js";
import { twoAccounts } from "./fixtures-account.js";
import { ACTION_A1, HASH_A, ORG_A, ORG_B, SITE_A, USER_A, action } from "./fixtures.js";

afterEach(cleanup);
beforeEach(() => {
  window.localStorage.clear();
});

const LIVE: ChatIdentity = {
  id: "00000000-0000-4000-8000-0000000000c1",
  provider: "telegram",
  destination_label: "@anna",
  state: "live",
  linked_at: "2026-12-01T09:00:00Z",
  revoked_at: null,
};
const PUBLISHED: PolicyVersion = {
  version: 2,
  document_hash: "sha256:" + "a".repeat(64),
  created_at: "2026-12-01T09:00:00Z",
  document: { version: 1, rules: [], default_effect: "REQUIRE_APPROVAL" } as never,
};

/**
 * Two orgs as the server keeps them: A has no key, no chat account and no published policy; B has
 * an agent key, a live Telegram account and policy version 2. Each read answers for the org signed
 * in when it is asked, as the API takes the org from the session.
 */
function twoOrgs() {
  const account = createFakeAccountApi(twoAccounts());
  let org = ORG_A;
  const asked: string[] = [];
  const fail = new Set<string>();
  const answer = <T,>(name: string, value: () => T): Promise<T> => {
    asked.push(`${org}:${name}`);
    return fail.has(name) ? Promise.reject(new Error("unreachable")) : Promise.resolve(value());
  };
  const api: SetupApi = {
    listApiKeys: (cursor) =>
      fail.has("keys") ? Promise.reject(new Error("unreachable")) : account.listApiKeys(cursor),
    listChatIdentities: () =>
      answer("chat", () => ({
        identities: org === ORG_B ? [LIVE] : [{ ...LIVE, state: "revoked" as const }],
      })),
    getPolicy: () =>
      answer("policy", (): PolicyVersion => (org === ORG_B ? PUBLISHED : { version: null })),
  };
  return {
    api,
    asked,
    fail,
    signInAs: (id: string) => {
      org = id;
      account.signInAs(id);
    },
  };
}

const state = (step: string) => screen.getByTestId(`setup-${step}`).getAttribute("data-state");
const progress = () => screen.getByTestId("setup-progress").textContent;

describe("setup checklist", () => {
  it("ticks each step from the signed-in org's own data, for two orgs", async () => {
    const orgs = twoOrgs();
    orgs.signInAs(ORG_A);
    const { unmount } = render(
      <SetupChecklist api={orgs.api} actionSeen={false} keyMade={false} />,
    );
    await waitFor(() => {
      expect(progress()).toBe("0 of 4 checked steps done.");
    });
    expect(state("key")).toBe("todo");
    expect(state("chat")).toBe("todo"); // a revoked account is not a connection
    expect(state("policy")).toBe("todo");
    expect(state("action")).toBe("todo");
    expect(state("decide")).toBe("manual");
    unmount();

    orgs.signInAs(ORG_B);
    render(<SetupChecklist api={{ ...orgs.api }} actionSeen={true} keyMade={false} />);
    await waitFor(() => {
      expect(progress()).toBe("4 of 4 checked steps done.");
    });
    expect(state("key")).toBe("done");
    expect(state("chat")).toBe("done");
    expect(state("policy")).toBe("done");
    expect(screen.getByTestId("setup-decide").textContent).toContain("Not tracked yet");
  });

  it("shows every step with Checking… first, so nothing moves when answers come", () => {
    const orgs = twoOrgs();
    orgs.signInAs(ORG_A);
    render(<SetupChecklist api={orgs.api} actionSeen={null} keyMade={false} />);
    expect(screen.getAllByRole("listitem")).toHaveLength(5);
    expect(progress()).toBe("Checking your setup…");
    for (const step of ["key", "action", "chat", "policy"]) expect(state(step)).toBe("checking");
  });

  it("a failed read is 'Could not check', never done or not done", async () => {
    const orgs = twoOrgs();
    orgs.signInAs(ORG_B);
    orgs.fail.add("chat");
    orgs.fail.add("keys");
    render(<SetupChecklist api={orgs.api} actionSeen={true} keyMade={false} />);
    await waitFor(() => {
      expect(progress()).toBe("2 of 4 checked steps done.");
    });
    expect(state("chat")).toBe("unknown");
    expect(state("key")).toBe("unknown");
    expect(screen.getByTestId("setup-chat").textContent).toContain("Could not check");
  });

  it("reads again for another client, and an earlier org's late answer is dropped", async () => {
    const orgs = twoOrgs();
    orgs.signInAs(ORG_B);
    let release: (answer: PolicyVersion) => void = () => undefined;
    const slow: SetupApi = {
      ...orgs.api,
      getPolicy: () =>
        new Promise<PolicyVersion>((resolve) => {
          release = resolve;
        }),
    };
    const { rerender } = render(<SetupChecklist api={slow} actionSeen={false} keyMade={false} />);
    orgs.signInAs(ORG_A);
    rerender(<SetupChecklist api={{ ...orgs.api }} actionSeen={false} keyMade={false} />);
    await waitFor(() => {
      expect(progress()).toBe("0 of 4 checked steps done.");
    });
    // Org B's answer, after A was shown: let every step of its chain run before looking.
    await act(async () => {
      release(PUBLISHED);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(state("policy")).toBe("todo");
    expect(orgs.asked).toContain(`${ORG_A}:policy`);
  });
});

describe("setup checklist on /start", () => {
  const OWN: ActionStatus = action(ACTION_A1, SITE_A, HASH_A).status;

  it("ticks the key when the page makes it and the action when the page sees it", async () => {
    const orgs = twoOrgs();
    orgs.signInAs(ORG_A);
    const account = createFakeAccountApi(twoAccounts());
    account.signInAs(ORG_A);
    const actions: ActionStatus[] = [];
    const api = {
      listActions: (): Promise<ActionList> =>
        Promise.resolve({ data: actions.slice(0, 1), next_cursor: null }),
      createApiKey: (body: Parameters<typeof account.createApiKey>[0]) =>
        account.createApiKey(body),
    };
    render(<Onboarding api={api} setup={orgs.api} userId={USER_A} workspace="Sample" pollMs={5} />);
    await waitFor(() => {
      expect(state("action")).toBe("todo");
    });
    expect(state("key")).toBe("todo");

    fireEvent.click(screen.getByRole("button", { name: "Create the key for sample-agent" }));
    await waitFor(() => {
      expect(state("key")).toBe("done");
    });
    actions.push(OWN);
    await waitFor(() => {
      expect(state("action")).toBe("done");
    });
    expect(progress()).toBe("2 of 4 checked steps done.");
  });

  it("says it could not check the first action while the page's look fails, then ticks it", async () => {
    const orgs = twoOrgs();
    orgs.signInAs(ORG_B);
    const account = createFakeAccountApi(twoAccounts());
    account.signInAs(ORG_B);
    let failing = true;
    const api = {
      listActions: (): Promise<ActionList> =>
        failing
          ? Promise.reject(new TypeError("network"))
          : Promise.resolve({ data: [OWN], next_cursor: null }),
      createApiKey: (body: Parameters<typeof account.createApiKey>[0]) =>
        account.createApiKey(body),
    };
    render(<Onboarding api={api} setup={orgs.api} userId={USER_A} workspace="Sample" pollMs={5} />);
    await waitFor(() => {
      expect(state("action")).toBe("unknown");
    });
    expect(screen.getByTestId("setup-action").textContent).toContain("Could not check");
    failing = false;
    await waitFor(() => {
      expect(state("action")).toBe("done");
    });
  });

  it("is not shown without its reads", async () => {
    const account = createFakeAccountApi(twoAccounts());
    account.signInAs(ORG_A);
    render(
      <Onboarding
        api={{
          listActions: () => Promise.resolve({ data: [], next_cursor: null }),
          createApiKey: (body) => account.createApiKey(body),
        }}
        userId={USER_A}
        workspace="Sample"
      />,
    );
    await screen.findByText("Waiting for your first action…");
    expect(screen.queryByRole("region", { name: "Your setup" })).toBeNull();
  });
});
