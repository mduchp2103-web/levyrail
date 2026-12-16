import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiProblem } from "../src/api.js";
import { type SetupApi, SetupChecklist } from "../src/SetupChecklist.js";
import { ORG_A, ORG_B } from "./fixtures.js";

/**
 * The checklist says a step could not be checked only once every read has answered: a read that
 * fails while another is still on its way shows no alert yet, so the count of unknown steps is not
 * said early and then changed. The per-step reads run on an API without the onboarding read (404).
 * Two orgs: A has not published a policy, B has.
 */
afterEach(cleanup);
beforeEach(() => {
  window.localStorage.clear();
});

/** A tick for the rejected read to land and the component to render it. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("the checklist while some reads are still on their way", () => {
  it("a failed read shows no alert until the last read answers (org A then B)", async () => {
    for (const org of [ORG_A, ORG_B]) {
      let answerKeys: (value: { data: never[]; next_cursor: null }) => void = () => {};
      const api: SetupApi = {
        getOnboarding: () => Promise.reject(new ApiProblem({ status: 404, code: "not_found" })),
        listApiKeys: () =>
          new Promise((resolve) => {
            answerKeys = resolve;
          }),
        listChatIdentities: () => Promise.reject(new TypeError("network")),
        getPolicy: () =>
          Promise.resolve(
            org === ORG_B
              ? {
                  version: 2,
                  document_hash: "sha256:b",
                  created_at: "2026-12-01T00:00:00Z",
                  document: {
                    schema: "levyrail.policy.v1" as const,
                    default: "DENY" as const,
                    rules: [],
                  },
                }
              : { version: null },
          ),
      };
      render(<SetupChecklist api={api} actionSeen={false} keyMade={false} />);
      await settle();
      expect(screen.getByTestId("setup-progress").textContent).toBe("Checking your setup…");
      expect(screen.queryByRole("alert")).toBeNull();
      answerKeys({ data: [], next_cursor: null });
      await waitFor(() => {
        expect(screen.queryByRole("alert")?.textContent).toMatch(
          /^1 of 4 steps could not be checked\./,
        );
      });
      expect(screen.getByTestId("setup-progress").textContent).toBe(
        `${org === ORG_B ? 1 : 0} of 4 checked steps done.`,
      );
      cleanup();
    }
  });
});
