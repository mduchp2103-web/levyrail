import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionDetail } from "../src/ActionDetail.js";
import { createFakeApi } from "../src/fake-api.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

/**
 * "Proposed content" wraps on the action page: a person reads all of it before deciding (hard
 * rule 4), so a long line never runs off the card; text reads in the body font (C12 on #2215).
 */
const css = readFileSync(join(import.meta.dirname, "..", "src", "styles.css"), "utf8");
const rule = (selector: string) => {
  const at = css.indexOf(`${selector} {`);
  return at === -1 ? "" : css.slice(at, css.indexOf("}", at));
};

describe("proposed content wraps and is never cut off", () => {
  it("the content block wraps, and text uses the body font", () => {
    expect(rule(".content-field")).toMatch(/white-space:\s*pre-wrap/);
    expect(rule(".content-field")).toMatch(/overflow-wrap:\s*anywhere/);
    expect(rule(".content-field--text")).toMatch(/font-family:\s*var\(--lr-font-sans\)/);
  });

  it.each([
    [ORG_A, ACTION_A1, 0],
    [ORG_B, ACTION_B1, 1],
  ] as const)("each field of workspace %s carries the class", async (org, id, index) => {
    const orgs = twoOrgs();
    Object.assign(orgs[index]?.actions[0] ?? {}, {
      content: { title: "A long title that goes on", body: "Line one.\nLine two.", meta: { n: 1 } },
    });
    const api = createFakeApi(orgs);
    api.signInAs(org);
    render(<ActionDetail api={api} id={id} />);
    const title = await screen.findByRole("group", { name: "title" });
    expect(title.className).toBe("content-field content-field--text");
    expect(screen.getByRole("group", { name: "body" }).className).toBe(
      "content-field content-field--text",
    );
    // A structured value keeps the mono font, and still wraps.
    expect(screen.getByRole("group", { name: "meta" }).className).toBe("content-field");
  });
});
