// The QR of a receipt's public page (ADR-031; C4's conditions, levyrail-ops #4 7844780938): it
// decodes back to exactly `<origin>/r/<public_id>`, read from the SVG we draw, not from the
// library's own output; and anything that is not a 22-character base64url id or a bare origin gets
// no code at all. Two receipts of two workspaces (rule 16).
import { cleanup, render, screen } from "@testing-library/react";
import jsQR from "jsqr";
import { afterEach, describe, expect, it } from "vitest";
import { ReceiptQr, receiptPageUrl } from "../src/ReceiptQr.js";

afterEach(cleanup);

const ORIGIN = "https://app.levyrail.com";
const RECEIPTS = [
  { workspace: "A", publicId: "pAb0_-Zz9xYwVuTsRqPoNm" },
  { workspace: "B", publicId: "Qq11Ww22Ee33Rr44Tt55Yy" },
] as const;

/** Reads the drawn SVG back into pixels (4 px a module) and decodes it, as a phone camera would. */
function decode(svg: SVGSVGElement): string | null {
  const box = Number(svg.getAttribute("viewBox")?.split(" ")[2]);
  const d = svg.querySelector("path")?.getAttribute("d") ?? "";
  const scale = 4;
  const side = box * scale;
  const pixels = new Uint8ClampedArray(side * side * 4).fill(255);
  for (const m of d.matchAll(/M(\d+) (\d+)h1v1h-1z/g)) {
    const c = Number(m[1]);
    const r = Number(m[2]);
    for (let y = r * scale; y < (r + 1) * scale; y++)
      for (let x = c * scale; x < (c + 1) * scale; x++) {
        const i = (y * side + x) * 4;
        pixels[i] = pixels[i + 1] = pixels[i + 2] = 0;
      }
  }
  return jsQR(pixels, side, side)?.data ?? null;
}

describe("the receipt QR", () => {
  for (const { workspace, publicId } of RECEIPTS)
    it(`workspace ${workspace}: decodes back to exactly its public page`, () => {
      render(<ReceiptQr origin={ORIGIN} publicId={publicId} />);
      const svg = screen.getByRole<SVGSVGElement & HTMLElement>("img", {
        name: "QR code of this receipt's public page",
      });
      expect(decode(svg)).toBe(`${ORIGIN}/r/${publicId}`);
    });

  it("the two receipts give two different codes", () => {
    const paths = RECEIPTS.map(({ publicId }) => {
      const { container } = render(<ReceiptQr origin={ORIGIN} publicId={publicId} />);
      const d = container.querySelector("path")?.getAttribute("d");
      cleanup();
      return d;
    });
    expect(paths[0]).not.toBe(paths[1]);
  });

  it.each([
    ["too short", "abc"],
    ["too long", "pAb0_-Zz9xYwVuTsRqPoNmX"],
    ["not base64url", "pAb0_-Zz9xYwVuTsRqPoN/"],
    ["a path in the id", "../../v1/actions?x=1abc"],
    ["empty", ""],
  ])("an id that is %s: no code", (_, publicId) => {
    const { container } = render(<ReceiptQr origin={ORIGIN} publicId={publicId} />);
    expect(container.innerHTML).toBe("");
    expect(receiptPageUrl(ORIGIN, publicId)).toBeNull();
  });

  it.each([
    ["with a path", "https://app.levyrail.com/x"],
    ["with a trailing slash", "https://app.levyrail.com/"],
    ["not http(s)", "javascript:alert(1)"],
    ["not a URL", "app.levyrail.com"],
    ["with a user", "https://u@app.levyrail.com"],
  ])("an origin %s: no code", (_, origin) => {
    const { container } = render(<ReceiptQr origin={origin} publicId={RECEIPTS[0].publicId} />);
    expect(container.innerHTML).toBe("");
  });

  it("a local origin (the dev server) is accepted as given", () => {
    expect(receiptPageUrl("http://localhost:5173", RECEIPTS[1].publicId)).toBe(
      `http://localhost:5173/r/${RECEIPTS[1].publicId}`,
    );
  });
});
