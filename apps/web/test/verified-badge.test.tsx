import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createApiClient } from "../src/api.js";
import { PublicReceiptPage } from "../src/PublicReceipt.js";
import { press } from "./keyboard-helpers.js";

afterEach(cleanup);

/** Two sites' receipts (rule 16): the badge never mixes one receipt's checks or link into another. */
const RECEIPT = (host: string, times: readonly string[]) => ({
  schema: "levyrail.public_receipt.v1",
  action_id: "00000000-0000-4000-8000-000000000a01",
  type: "cms.publish_post",
  snapshot: { hash: "a".repeat(64) },
  target: { host },
  verification: {
    checks: times.map((checked_at, i) => ({ check: `check_${i}`, result: "pass", checked_at })),
  },
});
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function show(
  publicId: string,
  answer: () => Promise<Response>,
  copy?: (t: string) => Promise<void>,
) {
  const client = createApiClient(
    () => answer(),
    () => "",
  );
  render(<PublicReceiptPage client={client} publicId={publicId} copy={copy} />);
}
const live = () => document.querySelector<HTMLElement>("[data-badge-status]");

describe("Verified by Levyrail badge on the public receipt (api-spec §6.6; #278 7604538603)", () => {
  it("states the number of passed checks and the latest check time, out of order or not", async () => {
    show("pub_a", () =>
      Promise.resolve(
        json(
          200,
          RECEIPT("a.example", [
            "2026-12-01T00:00:02Z",
            "2026-12-03T10:00:00Z",
            "2026-12-02T00:00:00Z",
          ]),
        ),
      ),
    );
    const badge = await screen.findByRole("region", { name: "Verified by Levyrail" });
    expect(badge.textContent).toContain(
      "3 independent checks passed, the last at 3 Dec 2026, 10:00 UTC.",
    );
  });

  it("one check is singular", async () => {
    show("pub_b", () => Promise.resolve(json(200, RECEIPT("b.example", ["2026-12-01T00:00:01Z"]))));
    const badge = await screen.findByRole("region", { name: "Verified by Levyrail" });
    expect(badge.textContent).toContain(
      "1 independent check passed, the last at 1 Dec 2026, 00:00 UTC.",
    );
  });

  it.each([
    ["while loading", () => new Promise<Response>(() => undefined)],
    ["on the generic 404", () => Promise.resolve(json(404, { code: "not_found" }))],
    ["on a network failure", () => Promise.reject(new TypeError("network"))],
    [
      "on a check that did not pass",
      () =>
        Promise.resolve(
          json(200, {
            ...RECEIPT("a.example", ["2026-12-01T00:00:01Z"]),
            verification: {
              checks: [{ check: "x", result: "fail", checked_at: "2026-12-01T00:00:01Z" }],
            },
          }),
        ),
    ],
  ])("no badge and no embed code %s", async (_, answer) => {
    show("pub_a", answer);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(document.body.textContent).not.toContain("Verified by Levyrail");
    expect(screen.queryByRole("button", { name: "Copy badge code" })).toBeNull();
  });

  it("the embed code is a plain text link to this receipt, with the id kept inside its path segment", async () => {
    show('x"><script>', () =>
      Promise.resolve(json(200, RECEIPT("a.example", ["2026-12-01T00:00:01Z"]))),
    );
    const code = await screen.findByRole("textbox", { name: "Badge code" });
    expect((code as HTMLTextAreaElement).value).toBe(
      `<a href="${window.location.origin}/r/x%22%3E%3Cscript%3E">Verified by Levyrail</a>`,
    );
    expect(code.hasAttribute("readonly")).toBe(true);
  });

  it("two receipts of two sites each link to their own id", async () => {
    show("pub_a", () => Promise.resolve(json(200, RECEIPT("a.example", ["2026-12-01T00:00:01Z"]))));
    const a = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Badge code" });
    expect(a.value).toContain('/r/pub_a"');
    cleanup();
    show("pub_b", () => Promise.resolve(json(200, RECEIPT("b.example", ["2026-12-02T00:00:01Z"]))));
    const b = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Badge code" });
    expect(b.value).toContain('/r/pub_b"');
    expect(b.value).not.toContain("pub_a");
    expect(document.body.textContent).not.toContain("a.example");
  });

  it("Copy, by keyboard, puts the code on the clipboard and says so in a live region that is always there", async () => {
    const copied: string[] = [];
    show(
      "pub_a",
      () => Promise.resolve(json(200, RECEIPT("a.example", ["2026-12-01T00:00:01Z"]))),
      (t) => {
        copied.push(t);
        return Promise.resolve();
      },
    );
    const copy = await screen.findByRole("button", { name: "Copy badge code" });
    // The status line exists, empty, before any press: no layout jump, and it is announced.
    expect(live()?.getAttribute("aria-live")).toBe("polite");
    expect(live()?.textContent).toBe("");
    await act(async () => {
      press(copy);
      await Promise.resolve();
    });
    expect(copied).toEqual([
      `<a href="${window.location.origin}/r/pub_a">Verified by Levyrail</a>`,
    ]);
    expect(live()?.textContent).toBe("Copied.");
    expect(document.activeElement).toBe(copy);
  });

  it("a browser that refuses the clipboard is told to copy by hand; the code stays shown", async () => {
    show(
      "pub_a",
      () => Promise.resolve(json(200, RECEIPT("a.example", ["2026-12-01T00:00:01Z"]))),
      () => Promise.reject(new Error("denied")),
    );
    const copy = await screen.findByRole("button", { name: "Copy badge code" });
    await act(async () => {
      press(copy);
      await Promise.resolve();
    });
    expect(live()?.textContent).toBe(
      "Your browser would not copy. Select the code above and copy it.",
    );
    expect(screen.getByRole("textbox", { name: "Badge code" })).toBeTruthy();
  });

  it.each([
    ["a clipboard that throws before it returns a promise", "throws"],
    // jsdom, like a page served over http or an old webview, has no navigator.clipboard at all.
    ["a browser with no Clipboard API", "absent"],
  ])("%s is told to copy by hand, with no uncaught error (C7 should-fix)", async (_, kind) => {
    const throwing = () => {
      throw new TypeError("clipboard");
    };
    // jsdom has no Clipboard API, so the default copy below meets the same missing clipboard.
    expect((navigator as { clipboard?: unknown }).clipboard).toBeUndefined();
    show(
      "pub_a",
      () => Promise.resolve(json(200, RECEIPT("a.example", ["2026-12-01T00:00:01Z"]))),
      kind === "throws" ? throwing : undefined,
    );
    const copy = await screen.findByRole("button", { name: "Copy badge code" });
    await act(async () => {
      press(copy);
      await Promise.resolve();
    });
    expect(live()?.textContent).toBe(
      "Your browser would not copy. Select the code above and copy it.",
    );
  });
});
