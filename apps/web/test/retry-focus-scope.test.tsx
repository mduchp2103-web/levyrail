import { act, cleanup, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { Loading, LoadFailed } from "../src/PageState.js";
import { focused, press } from "./keyboard-helpers.js";

afterEach(cleanup);

// The focus after "Try again" belongs to that read only: another read shown under the same parent
// (AnomalyAlerts shows its alerts and its settings in one <section>) neither holds it up nor takes
// it, and a retry that ends with its alert still shown leaves nothing behind for later.

type Read = "loading" | "failed" | "ready";
type Controls = {
  setA: (r: Read) => void;
  setB: (r: Read) => void;
  setSaving: (s: boolean) => void;
};

/** Two reads, A and B, under one section, like AnomalyAlerts; `retryA` decides what A's retry does. */
function TwoReads({
  a0,
  b0,
  retryA,
  expose,
}: {
  a0: Read;
  b0: Read;
  retryA: (set: (r: Read) => void) => void;
  expose: (c: Controls) => void;
}) {
  const [a, setA] = useState<Read>(a0);
  const [b, setB] = useState<Read>(b0);
  const [saving, setSaving] = useState(false);
  expose({ setA, setB, setSaving });
  return (
    <main>
      <h1>Screen</h1>
      <section>
        {a === "loading" && <Loading>Loading A…</Loading>}
        {a === "failed" && (
          <LoadFailed
            onRetry={() => {
              retryA(setA);
            }}
          >
            Could not load A.
          </LoadFailed>
        )}
        {a === "ready" && <p>A is here.</p>}
        {b === "loading" && <Loading>Loading B…</Loading>}
        {b === "failed" && <LoadFailed onRetry={() => undefined}>Could not load B.</LoadFailed>}
        {b === "ready" && <p>B is here.</p>}
        {saving && <Loading>Saving…</Loading>}
      </section>
    </main>
  );
}

function setup(a0: Read, b0: Read, retryA: (set: (r: Read) => void) => void) {
  let c: Controls | undefined;
  render(
    <TwoReads
      a0={a0}
      b0={b0}
      retryA={retryA}
      expose={(x) => {
        c = x;
      }}
    />,
  );
  if (c === undefined) throw new Error("not rendered");
  return c;
}

const tryAgainA = () => {
  const alert = screen.getByText("Could not load A.", { exact: false });
  press(within(alert).getByRole("button", { name: "Try again" }));
};
const h1 = () => screen.getByRole("heading", { level: 1 });

describe("a retry is not confused by another read under the same parent", () => {
  it("A's retry succeeds while B has failed: the focus is on the heading, not B's alert", () => {
    const c = setup("failed", "failed", (set) => {
      set("loading");
    });
    act(tryAgainA);
    act(() => {
      c.setA("ready");
    });
    screen.getByText("A is here.");
    expect(focused()).toBe(h1());
  });

  it("A's retry is not held up by B loading since before the press", () => {
    const c = setup("failed", "loading", (set) => {
      set("loading");
    });
    act(tryAgainA);
    act(() => {
      c.setA("ready");
    });
    screen.getByText("Loading B…");
    expect(focused()).toBe(h1());
  });
});

describe("a retry that keeps its alert leaves nothing behind", () => {
  it("a later unrelated Loading that ends with the focus lost does not pull it to the old alert", () => {
    // The retry keeps the same alert (like ChatAccounts' reload) and fails again: nothing changes.
    const c = setup("failed", "ready", () => undefined);
    act(tryAgainA);
    const old = screen.getByText("Could not load A.", { exact: false });
    act(() => {
      c.setSaving(true);
    });
    (document.activeElement as HTMLElement).blur(); // the Save control went away
    act(() => {
      c.setSaving(false);
    });
    expect(focused()).not.toBe(old);
    expect(focused()).toBe(document.body);
  });
});
