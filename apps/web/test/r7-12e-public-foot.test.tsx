import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createApiClient } from "../src/api.js";
import { Root } from "../src/Root.js";

/**
 * Round 7, R7-12e (C12, ops #2 8135942890): a stranger who scanned the QR could not reach what a
 * Levyrail receipt is, or who runs the service: `/r` and `/rv` ended with their content. Both now
 * end with the sign-in card's footer and one link "What is a Levyrail receipt?" to the method, on
 * every state of the page (loading and not found too). Two ids of each.
 */
afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
});

const LINKS = [
  ["What is a Levyrail receipt?", "https://levyrail.com/receipt-standard"],
  ["levyrail.com", "https://levyrail.com"],
  ["Privacy", "https://levyrail.com/privacy"],
  ["Terms", "https://levyrail.com/terms"],
] as const;

function at(path: string) {
  window.history.replaceState(null, "", path);
  // Every read waits: the page stays on its loading state, and the footer is already there.
  const client = createApiClient(
    () => new Promise<Response>(() => undefined),
    () => "",
  );
  render(<Root client={client} humanCheck={() => Promise.reject(new Error("not used"))} />);
}

describe("R7-12e: the public pages say what Levyrail is", () => {
  it.each(["/r/pub_a", "/r/pub_b", "/rv/pub_a", "/rv/pub_b", "/r/", "/rv/a/b"])(
    "%s: the footer, with the method's link first",
    (path) => {
      at(path);
      const foot = screen.getByRole("contentinfo");
      const links = within(foot).getAllByRole("link");
      expect(links.map((a) => [a.textContent, a.getAttribute("href")])).toEqual(LINKS);
    },
  );
});
