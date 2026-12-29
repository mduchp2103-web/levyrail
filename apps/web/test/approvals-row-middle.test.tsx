import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionQueue } from "../src/ActionQueue.js";
import { createFakeApi } from "../src/fake-api.js";
import { ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

/** The Approvals row sits on one line: text cells and pill cells centred alike (C12). */
const css = readFileSync(join(import.meta.dirname, "..", "src", "styles.css"), "utf8");

describe("the Approvals row is centred, not top-aligned", () => {
  it("the queue's own table centres its cells", () => {
    expect(css).toMatch(/table\.action-queue td \{\s*vertical-align: middle;/);
  });

  it.each([ORG_A, ORG_B])("workspace %s: the table carries the class", async (org) => {
    const api = createFakeApi(twoOrgs());
    api.signInAs(org);
    render(<ActionQueue api={api} />);
    const table = await screen.findByRole("table");
    expect(table.classList.contains("action-queue")).toBe(true);
  });
});
