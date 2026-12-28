import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { ActionStatus } from "../src/levyrail-api.js";
import { ActionDetail } from "../src/ActionDetail.js";
import { createFakeApi, type FakeOrg } from "../src/fake-api.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

/**
 * Round 6, R6-12c (C12, ops #2 8134095469): Cancel and Resolve still emptied the page into a bare
 * "Loading…" while their request ran, the pattern #2603 removed from Approve and Reject. Now the
 * action stays drawn, dimmed and aria-busy, no button can be pressed, and the notice comes only
 * with the fresh read. Two orgs.
 */
afterEach(cleanup);

interface Gate {
  readonly promise: Promise<undefined>;
  readonly resolve: () => void;
}
function gate(): Gate {
  let resolve!: () => void;
  const promise = new Promise<undefined>((r) => {
    resolve = () => {
      r(undefined);
    };
  });
  return { promise, resolve };
}

/** The settle form needs a delegated UNKNOWN action; the cancel needs the default pending one. */
function unknownOrgs(): FakeOrg[] {
  const orgs = twoOrgs();
  for (const [i, id] of [ACTION_A1, ACTION_B1].entries()) {
    const a = orgs[i]?.actions[0];
    if (a === undefined) throw new Error("fixture");
    Object.assign(a.status, {
      status: { authorization: "AUTHORIZED", execution: "UNKNOWN", verification: "NOT_CHECKED" },
      execution_mode: "delegated",
    } satisfies Partial<ActionStatus>);
    Object.assign(a, {
      content: { note: `agent call ${id}` },
      target: { host: "api.example.test" },
    });
  }
  return orgs;
}

function gated(orgs: FakeOrg[], org: string) {
  const fake = createFakeApi(orgs);
  fake.signInAs(org);
  const post = gate();
  const reread: { gate: Gate | null } = { gate: null };
  const api = {
    ...fake,
    cancelAction: async (...args: Parameters<typeof fake.cancelAction>) => {
      await post.promise;
      reread.gate = gate();
      return fake.cancelAction(...args);
    },
    resolveAction: async (...args: Parameters<typeof fake.resolveAction>) => {
      await post.promise;
      reread.gate = gate();
      return fake.resolveAction(...args);
    },
    getAction: async (x: string) => {
      if (reread.gate !== null) await reread.gate.promise;
      return fake.getAction(x);
    },
  };
  return { api, post, reread };
}

const article = () => document.querySelector("article");
const enabledButtons = () =>
  [...document.querySelectorAll<HTMLButtonElement>("article button")].filter((b) => !b.disabled);

async function drawnAndBusyUntil(post: Gate, reread: { gate: Gate | null }, notice: RegExp) {
  expect(screen.queryByText("Loading…")).toBeNull();
  expect(article()?.getAttribute("aria-busy")).toBe("true");
  expect(enabledButtons()).toEqual([]);
  await act(async () => {
    post.resolve();
    await post.promise;
  });
  // The answer is in, the fresh read is not: still drawn, still busy, no notice yet.
  expect(screen.queryByText("Loading…")).toBeNull();
  expect(article()?.getAttribute("aria-busy")).toBe("true");
  expect(screen.queryByText(notice)).toBeNull();
  await act(async () => {
    reread.gate?.resolve();
    await reread.gate?.promise;
  });
  expect(article()?.getAttribute("aria-busy")).toBeNull();
  expect((await screen.findByRole("status")).textContent).toMatch(notice);
}

describe("R6-12c: Cancel and Resolve keep the action drawn while they run", () => {
  it.each([
    [ORG_A, ACTION_A1],
    [ORG_B, ACTION_B1],
  ])("org %s: Cancel", async (org, id) => {
    const orgs = twoOrgs();
    Object.assign(orgs[org === ORG_A ? 0 : 1]?.actions[0] ?? {}, {
      content: { summary: `the post of ${org}` },
    });
    const { api, post, reread } = gated(orgs, org);
    render(<ActionDetail api={api} id={id} />);
    fireEvent.click(await screen.findByRole("button", { name: "Cancel this action" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm: cancel" }));
    await drawnAndBusyUntil(post, reread, /^Cancelled\.$/);
  });

  it.each([
    [ORG_A, ACTION_A1],
    [ORG_B, ACTION_B1],
  ])("org %s: Resolve", async (org, id) => {
    const { api, post, reread } = gated(unknownOrgs(), org);
    render(<ActionDetail api={api} id={id} />);
    fireEvent.click(await screen.findByLabelText(/did NOT happen/));
    fireEvent.change(screen.getByLabelText(/Note/), {
      target: { value: "Checked the site by hand: nothing was posted." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Review" }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirm: record it" }));
    await drawnAndBusyUntil(post, reread, /^Recorded: /);
  });
});
