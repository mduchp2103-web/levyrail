import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { EvidencePackButton } from "../src/EvidencePackButton.js";
import type { PackApi } from "../src/evidence-pack.js";

/**
 * Round 7, R7-12i (C12 8145280173; spacing nits 8137888537): the pack's status line held an empty
 * line of height before anything was pressed, about 60 px in the verdict box and 90 px under the
 * button on `/r`. It now takes no room while empty, and stays mounted as the live region, so
 * "Preparing…" is still announced. And on `/r` and `/rv`, "Terms" no longer stands alone on its
 * line at 390 px: the first link has a line of its own, the three short ones share the next.
 */
afterEach(cleanup);

const css = (name: string) =>
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../src", name), "utf8");
const pack: PackApi = { downloadPack: () => new Promise(() => undefined) };

describe("R7-12i: the empty status line takes no room", () => {
  it.each([
    [{ kind: "public", publicId: "AAAAAAAAAAAAAAAAAAAAAA" }],
    [{ kind: "verification", id: "01940000-0000-7000-8000-0000000000b1" }],
  ] as const)("%o: mounted, empty, and collapsed by the CSS", (target) => {
    const { container } = render(<EvidencePackButton pack={pack} target={target} />);
    const status = container.querySelector('[role="status"].evidence-pack-status');
    expect(status).not.toBeNull();
    expect(status?.matches(":empty")).toBe(true);
    expect(css("evidence-pack.css")).toMatch(
      /\.evidence-pack-status:empty\s*\{[^}]*min-block-size:\s*0;[^}]*margin-block:\s*0;/,
    );
  });
});

describe("R7-12i: 'Terms' is not alone on its line", () => {
  it("the footer's first link takes a whole line", () => {
    expect(css("styles.css")).toMatch(
      /@media \(max-width: 479px\) \{\s*\.public-foot a:first-child\s*\{[^}]*flex-basis:\s*100%;[^}]*justify-content:\s*center;/,
    );
  });
});
