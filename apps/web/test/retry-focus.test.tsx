import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiProblem } from "../src/api.js";
import { ApiKeys } from "../src/ApiKeys.js";
import { createFakeAccountApi, type FakeAccountApi } from "../src/fake-account.js";
import { PolicyScreen } from "../src/PolicyScreen.js";
import type { PolicyApi, PolicyVersion } from "../src/policy.js";
import { UsageAndSwitch } from "../src/UsageAndSwitch.js";
import { twoAccounts } from "./fixtures-account.js";
import { ORG_A, ORG_B } from "./fixtures.js";
import { focused, press } from "./keyboard-helpers.js";

afterEach(cleanup);

// "Try again" goes away once the page reads again; a keyboard user must not land on <body>
// (WCAG 2.4.3). The focus goes to the screen's heading, or to the new alert if the read failed
// again, and only if it was lost.

const busy = () => new ApiProblem({ status: 503, code: "time_budget" });

/** Fails the first `fails` calls with a 503, then answers. */
function flaky<A extends unknown[], T>(real: (...a: A) => Promise<T>, fails = 1) {
  let left = fails;
  return (...a: A): Promise<T> => {
    if (left > 0) {
      left--;
      return Promise.reject(busy());
    }
    return real(...a);
  };
}

function account(org: string, name: "listApiKeys" | "getUsage", fails = 1): FakeAccountApi {
  const fake = createFakeAccountApi(twoAccounts());
  fake.signInAs(org);
  return name === "listApiKeys"
    ? {
        ...fake,
        listApiKeys: flaky(
          (...a: Parameters<FakeAccountApi["listApiKeys"]>) => fake.listApiKeys(...a),
          fails,
        ),
      }
    : { ...fake, getUsage: flaky(() => fake.getUsage(), fails) };
}

const POLICY = (version: number): PolicyVersion => ({
  version,
  document_hash: String(version).repeat(64).slice(0, 64),
  created_at: "2026-12-02T09:30:00.000Z",
  document: { schema: "levyrail.policy.v1", default: "REQUIRE_APPROVAL", rules: [] },
});
const policy = (version: number, fails = 1): PolicyApi => ({
  getPolicy: flaky(() => Promise.resolve(POLICY(version)), fails),
});

const inMain = (ui: ReactElement) => render(<main>{ui}</main>);
const heading = () => screen.getByRole("heading", { level: 1 });

async function pressTryAgain(region: HTMLElement = document.body) {
  const alert = await within(region).findByRole("alert");
  press(within(alert).getByRole("button", { name: "Try again" }));
}

describe("after Try again succeeds, the focus is on the heading", () => {
  for (const org of [ORG_A, ORG_B]) {
    it(`API keys (${org.slice(-1)})`, async () => {
      inMain(<ApiKeys api={account(org, "listApiKeys")} />);
      await pressTryAgain();
      await waitFor(() => {
        expect(screen.queryByRole("alert")).toBeNull();
        expect(screen.queryByRole("status")).toBeNull();
      });
      // Each workspace sees its own keys: none in A, one in B.
      if (org === ORG_A) screen.getByText("No keys yet.");
      else screen.getByText("lr_test_bbbbbbbb…");
      // The focus moves in a passive effect after the commit: wait for it.
      await waitFor(() => {
        expect(focused()).toBe(heading());
      });
    });

    it(`usage (${org.slice(-1)})`, async () => {
      inMain(<UsageAndSwitch api={account(org, "getUsage")} />);
      const usage = screen.getByRole("region", { name: "Usage" });
      await pressTryAgain(usage);
      await within(usage).findByText(/actions used/);
      // The focus moves in a passive effect after the commit: wait for it.
      await waitFor(() => {
        expect(focused()).toBe(heading());
      });
    });
  }

  for (const version of [3, 7]) {
    it(`policy (version ${version})`, async () => {
      inMain(<PolicyScreen api={policy(version)} />);
      await pressTryAgain();
      await waitFor(() => {
        expect(screen.queryByRole("status")).toBeNull();
      });
      expect(screen.queryByText("Could not read the policy.", { exact: false })).toBeNull();
      // The focus moves in a passive effect after the commit: wait for it.
      await waitFor(() => {
        expect(focused()).toBe(heading());
      });
    });
  }
});

describe("after Try again fails again", () => {
  for (const org of [ORG_A, ORG_B]) {
    it(`the focus is on the new alert (usage, ${org.slice(-1)})`, async () => {
      inMain(<UsageAndSwitch api={account(org, "getUsage", 2)} />);
      const usage = screen.getByRole("region", { name: "Usage" });
      await pressTryAgain(usage);
      await waitFor(() => {
        expect(within(usage).queryByRole("status")).toBeNull();
      });
      const again = within(usage).getByRole("alert");
      // The focus moves in a passive effect after the commit: wait for it.
      await waitFor(() => {
        expect(focused()).toBe(again);
      });
    });
  }
});

describe("a person who moved on keeps their place", () => {
  for (const version of [3, 7]) {
    it(`policy (version ${version})`, async () => {
      let answer: (v: PolicyVersion) => void = () => undefined;
      let calls = 0;
      const api: PolicyApi = {
        getPolicy: () => {
          calls++;
          if (calls === 1) return Promise.reject(busy());
          return new Promise((resolve) => (answer = resolve));
        },
      };
      render(
        <main>
          <PolicyScreen api={api} />
          <a href="#elsewhere">Elsewhere</a>
        </main>,
      );
      await pressTryAgain();
      const link = screen.getByRole("link", { name: "Elsewhere" });
      link.focus();
      answer(POLICY(version));
      await waitFor(() => {
        expect(screen.queryByRole("status")).toBeNull();
      });
      expect(focused()).toBe(link);
    });
  }
});
