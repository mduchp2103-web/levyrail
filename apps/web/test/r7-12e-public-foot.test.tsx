import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createApiClient } from "../src/api.js";
import { Root } from "../src/Root.js";

/**
 * Round 7, R7-12e (C12, ops #2 8135942890): a stranger who scanned the QR could not reach what a
 * Levyrail receipt is, or who runs the service: `/r` and `/rv` ended with their content. Both now
 * end with the sign-in card's footer and one link "What is a Levyrail receipt?" to the method, on
 * every state of the page once it has its answer (not found too; not under "Loading…", R7-12-F1).
 * Two ids of each.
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
  // Every read answers "not found": the page settles on its not-found state, with its footer.
  const client = createApiClient(
    () =>
      Promise.resolve(
        new Response(JSON.stringify({ code: "not_found" }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    () => "",
  );
  render(<Root client={client} humanCheck={() => Promise.reject(new Error("not used"))} />);
}

describe("R7-12e: the public pages say what Levyrail is", () => {
  it.each(["/r/pub_a", "/r/pub_b", "/rv/pub_a", "/rv/pub_b", "/r/", "/rv/a/b"])(
    "%s: the footer, with the method's link first",
    async (path) => {
      at(path);
      const foot = await screen.findByRole("contentinfo");
      const links = within(foot).getAllByRole("link");
      expect(links.map((a) => [a.textContent, a.getAttribute("href")])).toEqual(LINKS);
    },
  );
});
