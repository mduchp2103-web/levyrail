import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createApiClient } from "../src/api.js";
import { Root } from "../src/Root.js";

/**
 * Round 7, R7-12-F1 (C12 8160429152): while `/r` or `/rv` loads, its footer sat right under
 * "Loading…" and dropped about 870 px when the answer came (layout shift 0.109 on `/r`). The page
 * and its footer now stand in one column at least as tall as the screen, the footer at its foot,
 * so it starts where it ends. Two ids of each page.
 */
afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
});

const css = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "../src/styles.css"),
  "utf8",
);
const rule = (selector: string) => {
  const at = css.indexOf(`\n${selector} {`);
  return at < 0 ? "" : css.slice(at, css.indexOf("}", at));
};

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
/** Every read answers "not found": the page settles on its not-found state. */
const notFound = createApiClient(
  () => Promise.resolve(json(404, { code: "not_found" })),
  () => "",
);

describe('R7-12-F1 (C12 8160765012): no footer under "Loading…"', () => {
  it.each(["/r/pub_a", "/r/pub_b", "/rv/pub_a", "/rv/pub_b"])(
    "%s: none while the answer is out, then the footer once it lands",
    async (path) => {
      window.history.replaceState(null, "", path);
      let answer: (r: Response) => void = () => undefined;
      const client = createApiClient(
        () =>
          new Promise<Response>((r) => {
            answer = r;
          }),
        () => "",
      );
      render(<Root client={client} humanCheck={() => Promise.reject(new Error("not used"))} />);
      await screen.findByText("Loading…");
      expect(screen.queryByRole("contentinfo")).toBeNull();
      answer(json(404, { code: "not_found" }));
      await screen.findByRole("contentinfo");
      expect(screen.queryByText("Loading…")).toBeNull();
    },
  );
});

describe("R7-12-F1: the public footer starts at the foot of the screen", () => {
  it.each(["/r/pub_a", "/r/pub_b", "/rv/pub_a", "/rv/pub_b"])(
    "%s: the page and its footer share one full-height column",
    async (path) => {
      window.history.replaceState(null, "", path);
      render(<Root client={notFound} humanCheck={() => Promise.reject(new Error("not used"))} />);
      const foot = await screen.findByRole("contentinfo");
      const column = foot.parentElement;
      expect(column?.className).toBe("public-page");
      expect(column?.querySelector(":scope > main")).not.toBeNull();
      expect(column?.lastElementChild).toBe(foot);
    },
  );

  it("the column fills the screen, the page takes its width, and the footer is pushed down", () => {
    const page = rule(".public-page");
    expect(page).toMatch(/display: flex;/);
    expect(page).toMatch(/flex-direction: column;/);
    expect(page).toMatch(
      /min-height: calc\(100svh - env\(safe-area-inset-top\) - env\(safe-area-inset-bottom\)\);/,
    );
    expect(rule(".public-page > main")).toMatch(/width: 100%;/);
    expect(rule(".auth-foot")).toMatch(/margin-top: auto;/);
  });
});
