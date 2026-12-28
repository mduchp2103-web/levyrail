import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionDetail } from "../src/ActionDetail.js";
import { createFakeApi } from "../src/fake-api.js";
import { ACTION_A1, ACTION_B1, HASH_A, HASH_B, ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

/**
 * Round 5, L3-F2 (C12, ops #5 8127883699): Approve emptied the page into a bare "Loading…"
 * for the POST and the re-read (4.1 s at a 2 s lag). Now the action stays drawn, dimmed and
 * aria-busy; the pressed button is busy, its icon a spinner (C12 on #2603: its label and width
 * never change), and no button can be pressed; the notice comes only once the server's answer and the fresh read are in: nothing
 * says "approved" before the server does. Two orgs.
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

function setup(org: string) {
  const orgs = twoOrgs();
  Object.assign(orgs[org === ORG_A ? 0 : 1]?.actions[0] ?? {}, {
    content: { summary: `the post of ${org}` },
  });
  const fake = createFakeApi(orgs);
  fake.signInAs(org);
  const post = gate();
  const reread: { gate: Gate | null } = { gate: null };
  const sent: string[] = [];
  const api = {
    ...fake,
    decideApproval: async (...args: Parameters<typeof fake.decideApproval>) => {
      sent.push(args[1].snapshot_hash);
      await post.promise;
      reread.gate = gate();
      return fake.decideApproval(...args);
    },
    getAction: async (x: string) => {
      if (reread.gate !== null) await reread.gate.promise;
      return fake.getAction(x);
    },
  };
  return { api, post, reread, sent };
}

const article = () => document.querySelector("article");

describe("L3-F2: Approve keeps the action drawn while it is sent and read again", () => {
  it.each([
    [ORG_A, ACTION_A1, HASH_A, HASH_B],
    [ORG_B, ACTION_B1, HASH_B, HASH_A],
  ])(
    "org %s: dimmed and busy, the pressed button busy, then 'Approved.' after the fresh read",
    async (org, id, hash, other) => {
      const { api, post, reread, sent } = setup(org);
      render(<ActionDetail api={api} id={id} />);
      fireEvent.click(await screen.findByRole("button", { name: "Approve this version" }));

      // Sent once, with the hash on the screen; the page is still there, busy.
      expect(sent).toEqual([hash]);
      expect(article()?.getAttribute("aria-busy")).toBe("true");
      expect(screen.queryByText("Loading…")).toBeNull();
      expect(screen.getByTestId("snapshot-hash").textContent).toBe(hash);
      const pressed = screen.getByRole<HTMLButtonElement>("button", {
        name: "Approve this version",
      });
      expect(pressed.disabled).toBe(true);
      expect(pressed.getAttribute("aria-busy")).toBe("true");
      expect(screen.getByRole<HTMLButtonElement>("button", { name: "Reject" }).disabled).toBe(true);
      expect(screen.queryByText("Approved.")).toBeNull();

      // The server answered, the re-read is out: still nothing says approved.
      await act(async () => {
        post.resolve();
        await Promise.resolve();
      });
      expect(screen.queryByText("Approved.")).toBeNull();
      expect(article()?.getAttribute("aria-busy")).toBe("true");

      await act(async () => {
        reread.gate?.resolve();
        await Promise.resolve();
      });
      expect(await screen.findByText("Approved.")).toBeTruthy();
      expect(article()?.hasAttribute("aria-busy")).toBe(false);
      expect(sent).toEqual([hash]);
      expect(document.body.textContent).not.toContain(other);
    },
  );

  it.each([
    [ORG_A, ACTION_A1],
    [ORG_B, ACTION_B1],
  ])("org %s: a reject's button is busy while it is sent", async (org, id) => {
    const { api, post, reread } = setup(org);
    render(<ActionDetail api={api} id={id} />);
    fireEvent.click(await screen.findByRole("button", { name: "Reject" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm: reject" }));
    expect(article()?.getAttribute("aria-busy")).toBe("true");
    const rejecting = screen.getByRole<HTMLButtonElement>("button", { name: "Reject" });
    expect(rejecting.disabled).toBe(true);
    expect(rejecting.getAttribute("aria-busy")).toBe("true");
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "Approve this version" }).disabled,
    ).toBe(true);
    await act(async () => {
      post.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      reread.gate?.resolve();
      await Promise.resolve();
    });
    expect(await screen.findByText("Rejected.")).toBeTruthy();
  });
});

/** C12 on #2603 (8128949191): the in-flight button keeps its colour, its words and its width. */
describe("L3-F2: the in-flight button", () => {
  const css = (file: string) =>
    readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "src", file), "utf8");

  it.each([
    [ORG_A, ACTION_A1],
    [ORG_B, ACTION_B1],
  ])(
    "org %s: the label never changes; the pressed button's icon becomes a spinner",
    async (org, id) => {
      const { api } = setup(org);
      render(<ActionDetail api={api} id={id} />);
      const approve = await screen.findByRole("button", { name: "Approve this version" });
      const reject = screen.getByRole("button", { name: "Reject" });
      expect(approve.querySelector(".decision-spinner")).toBeNull();
      fireEvent.click(approve);
      // Same element, same words: nothing about its size changes at the press.
      expect(screen.getByRole("button", { name: "Approve this version" })).toBe(approve);
      expect(approve.textContent).toBe("Approve this version");
      expect(approve.querySelector(".lr-btn-icon .decision-spinner")).not.toBeNull();
      expect(reject.hasAttribute("aria-busy")).toBe(false);
      expect(reject.querySelector(".decision-spinner")).toBeNull();
    },
  );

  it("the busy button's label stays drawn, at full colour (4.5:1, not the disabled 0.5)", () => {
    const s = css("styles.css");
    expect(s).toMatch(
      /\.decision-bar \.decision-buttons > \.lr-btn\.lr-btn\[aria-busy="true"\] > \* \{[^}]*opacity: 1;/,
    );
  });
});
