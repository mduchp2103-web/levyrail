import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createApiClient } from "../src/api.js";
import { Root } from "../src/Root.js";

/**
 * After "Try again" on a public receipt whose read failed twice, the focus lands on the alert,
 * whatever order the click, the draw and its effects come in (C14, ops #4 8059537893). The orders
 * below lost it: the focus stayed on <body> (walk13's red run at 589abe10).
 */
afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
});

const g = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean | undefined };

/** The first read fails at once; later reads fail after `delay` ms, or at once when it is 0. */
function failingClient(delay: number, reads: { n: number }) {
  return createApiClient(
    () => {
      reads.n++;
      return reads.n > 1 && delay > 0
        ? new Promise<Response>((_, reject) => {
            setTimeout(() => {
              reject(new TypeError("network"));
            }, delay);
          })
        : Promise.reject(new TypeError("network"));
    },
    () => "",
  );
}

function tryAgain(): HTMLButtonElement | undefined {
  return [...document.querySelectorAll("button")].find((b) => b.textContent === "Try again");
}

describe("/r: the focus after a second failed read (C14)", () => {
  it("A: a click flushed by act as soon as the button is drawn, the answer 5 ms later", async () => {
    window.history.replaceState(null, "", "/r/pub_a");
    const reads = { n: 0 };
    let clicked = false;
    const watch = new MutationObserver(() => {
      const b = tryAgain();
      if (b === undefined || clicked) return;
      clicked = true;
      const before = g.IS_REACT_ACT_ENVIRONMENT;
      g.IS_REACT_ACT_ENVIRONMENT = true;
      fireEvent.click(b);
      g.IS_REACT_ACT_ENVIRONMENT = before;
    });
    watch.observe(document.body, { childList: true, subtree: true });
    render(
      <Root client={failingClient(5, reads)} humanCheck={() => Promise.reject(new Error("x"))} />,
    );
    await waitFor(
      () => {
        expect(reads.n).toBe(2);
      },
      { timeout: 4000 },
    );
    await new Promise((r) => setTimeout(r, 400));
    watch.disconnect();
    expect(document.activeElement).toBe(screen.getByRole("alert"));
  });

  it("C: a plain click 200 ms after the button is drawn, the answer at once", async () => {
    window.history.replaceState(null, "", "/r/pub_a");
    const reads = { n: 0 };
    let clicked = false;
    const watch = new MutationObserver(() => {
      setTimeout(() => {
        const b = tryAgain();
        if (b === undefined || clicked) return;
        clicked = true;
        b.click();
      }, 200);
    });
    watch.observe(document.body, { childList: true, subtree: true });
    render(
      <Root client={failingClient(0, reads)} humanCheck={() => Promise.reject(new Error("x"))} />,
    );
    await waitFor(
      () => {
        expect(reads.n).toBe(2);
      },
      { timeout: 4000 },
    );
    await new Promise((r) => setTimeout(r, 400));
    watch.disconnect();
    expect(document.activeElement).toBe(screen.getByRole("alert"));
  });
});
