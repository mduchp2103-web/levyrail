import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { CheckName } from "../src/PublicVerification.js";

/**
 * Round 7, R7-12f (C12, ops #2 8135942890; words C9 8137037674): `/rv` showed a check's raw name,
 * broken inside a word at 390 px (`page_fou` / `nd`). A name the public receipt has words for
 * reads as those words, its name kept in `title`; any other name stays as given, in `<code>`, with
 * no invented English, and breaks only after an underscore, never inside a word. Two names of two
 * adapters, and the three the receipt knows.
 */
afterEach(cleanup);

const shown = (check: string) => render(<CheckName check={check} />).container;

describe("R7-12f: a check's name on /rv", () => {
  it.each([
    ["public_url", "Read the page at its public address and matched it to this post"],
    ["rest_readback", "Read the post back through the site's API: its status and its content"],
    [
      "http_check",
      "Called the address set before approval and compared the answer with what was declared",
    ],
    // C9 8143214699: verify stores one name for every service's check.
    [
      "connector_read",
      "Read it back from the service through the connection, and compared it with what was declared",
    ],
  ])("%s: the receipt's words, the name kept in title", (check, words) => {
    const c = shown(check);
    expect(c.textContent).toBe(words);
    expect(c.querySelector(`[title="${check}"]`)).not.toBeNull();
    expect(c.querySelector("code")).toBeNull();
  });

  it.each([
    ["page_found", ["page_", "found"]],
    ["title", ["title"]],
    ["object_older_than_token", ["object_", "older_", "than_", "token"]],
  ])("%s: as given, in <code>, breaking only after an underscore", (check, parts) => {
    const code = shown(check).querySelector("code");
    expect(code?.textContent).toBe(check);
    const pieces = (code?.innerHTML ?? "").split("<wbr>");
    expect(pieces).toEqual(parts);
  });

  it("the code never breaks inside a word, and the caption sits at the start", () => {
    const css = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "..", "src", "public-receipt.css"),
      "utf8",
    );
    const rule = (sel: string) =>
      new RegExp(`\\n${sel.replace(/[.]/g, "\\.")} \\{([^}]*)\\}`).exec(css)?.[1] ?? "";
    expect(rule(".public-verification-checks code")).toContain("overflow-wrap: normal;");
    expect(rule(".public-verification-checks code")).toContain("word-break: keep-all;");
    expect(rule(".public-verification-checks caption")).toContain("text-align: start;");
  });
});
