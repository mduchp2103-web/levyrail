import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createApiClient } from "../src/api.js";
import { PUBLIC_TITLE, Root } from "../src/Root.js";

/**
 * The public receipt names its tab (WCAG 2.4.2), whatever the answer, and shows the values a reader
 * compares character by character (type, snapshot hash) in a fixed-width face. Two receipts.
 */
afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
  document.title = "Levyrail";
});

const receipt = (n: 1 | 2) => ({
  schema: "levyrail.public_receipt.v1",
  action_id: `00000000-0000-4000-8000-000000000a0${n}`,
  type: n === 1 ? "cms.publish_post" : "http.request",
  snapshot: { hash: String(n).repeat(64) },
  verification: {
    checks: [{ check: "public_url", result: "pass", checked_at: "2026-12-01T00:00:01Z" }],
  },
});
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function open(path: string, answers: Record<string, () => Response>) {
  window.history.replaceState(null, "", path);
  const client = createApiClient(
    (url) => {
      const answer = answers[url instanceof Request ? url.url : url.toString()];
      return answer ? Promise.resolve(answer()) : new Promise<Response>(() => undefined);
    },
    () => "",
  );
  render(<Root client={client} humanCheck={() => Promise.reject(new Error("not used"))} />);
}

describe("public receipt: tab title and fixed-width values", () => {
  it.each([1, 2] as const)(
    "receipt %i: the title names the page, type and hash are code",
    async (n) => {
      open(`/r/pub_${n}`, { [`/public/receipts/pub_${n}`]: () => json(200, receipt(n)) });
      await screen.findByRole("heading", { level: 1, name: "Levyrail receipt" });
      expect(document.title).toBe(PUBLIC_TITLE);
      expect(PUBLIC_TITLE).toBe("Public receipt · Levyrail");
      expect(screen.getByText(String(n).repeat(64)).tagName).toBe("CODE");
      expect(screen.getByText(receipt(n).type).tagName).toBe("CODE");
    },
  );

  it.each([
    ["loading", "/r/pub_slow"],
    ["not found", "/r/pub_gone"],
    ["a malformed id", "/r/%E0%A4%A"],
    ["no id", "/r"],
  ])("%s: the same title", async (_name, path) => {
    open(path, { "/public/receipts/pub_gone": () => json(404, { code: "not_found" }) });
    await screen.findByRole("heading", { level: 1 });
    expect(document.title).toBe(PUBLIC_TITLE);
  });
});
