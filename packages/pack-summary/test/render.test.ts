// summary.pdf (docs/design/pdf/summary-pdf.md): what it says, that the same input gives the same bytes,
// its tags, and that nothing in it runs, fetches or leads anywhere.
import { createHash } from "node:crypto";
import jsqr from "jsqr";
import { describe, expect, it, vi } from "vitest";
import { MAX_FILE_ROWS, type PackSummary, formatSize, formatTime, renderSummary } from "../src/index.js"; // prettier-ignore
import { qrPixels, readPdf } from "./read-pdf.js";

const scan = jsqr as unknown as typeof jsqr.default;
const sha = (x: string) => createHash("sha256").update(x).digest("hex");
const ID = "4f7c2a90-1b3e-4d5a-9c8e-2f6b1a0d7e31";
const URL_ = "https://app.levyrail.example/r/Ab3dEf6hIj9kLmN0pQrStU";
const file = (path: string, size = "4812") => ({ path, size, sha256: sha(path) });
const base: PackSummary = {
  receiptId: ID,
  documentId: sha("list"),
  stateAsOf: new Date("2026-12-25T08:10:59Z"),
  title: "Publish a WordPress post",
  status: "VERIFIED",
  signature: [
    { text: "Signed by Levyrail · key" },
    { text: "lr-202612-0a1b2c3d", mono: true },
    { text: "· Version 3" },
  ],
  publicUrl: URL_,
  receipt: [
    { label: "Receipt", value: `rcpt_${ID}`, mono: true },
    { label: "Cost, metered (not reconciled)", value: "0.042118 USD" },
  ],
  checks: [{ check: "The post is public", result: "Passed", checkedAt: "24 Dec 2026, 21:40 UTC" }],
  confirmations: [
    { party: "Agency", lines: ["Confirmed by the agency", "Withdrawn by the agency"] },
    { party: "Client", lines: [] },
  ],
  files: [file("README.txt"), { path: "snapshot/title.json", size: null, sha256: null }],
  proof: "The proof is in the signed files of this pack.",
};
const read = async (over: Partial<PackSummary> = {}) =>
  readPdf(await renderSummary({ ...base, ...over }));

describe("summary.pdf", () => {
  it("says every line of the template, in its order", async () => {
    const { pages } = await read();
    expect(pages).toEqual([
      [
        "This summary is a copy. The proof is in the signed files of this pack.",
        "Publish a WordPress post",
        "VERIFIED",
        ...["Signed by Levyrail · key ", "lr-202612-0a1b2c3d ", "· Version 3"],
        ...["app.levyrail.exampl", "e/r/Ab3dEf6hIj9kLmN", "0pQrStU"],
        ...["Receipt", "Receipt", `rcpt_${ID}`, "Cost, metered (not reconciled)", "0.042118 USD"],
        ...["Checks", "Check", "Result", "Checked at"],
        ...["The post is public", "Passed", "24 Dec 2026, 21:40 UTC"],
        ...["Confirmations", "Party", "State", "Agency", "Confirmed by the agency"],
        ...["", "Withdrawn by the agency", "Client", "None"],
        ...["Files in this pack", "File", "Bytes", "sha256"],
        ...["README.txt", "4\u2009812", sha("README.txt")],
        ...["snapshot/title.json", "–", "Withheld from this pack"],
        "manifest.json lists this summary and manifest.jws signs that list, so this summary cannot hold their hashes. It does not list itself.",
        "What this summary does not show",
        ...["•", "that the receipt is true;", "•", "that the action happened at that time;"],
        ...["•", "that no receipt was left out;"],
        ...["•", "that nothing changed after the time in the footer."],
        "The proof is in the signed files of this pack.",
        `Receipt ${ID} · State as of 25 Dec 2026, 08:10 UTC · Page 1 of 1`,
      ].filter((l) => l !== ""),
    ]);
  });

  it("gives the same bytes at another time, and others for another list or another state", async () => {
    const one = await renderSummary(base);
    vi.useFakeTimers({ now: new Date("2031-01-01T00:00:00Z"), toFake: ["Date"] });
    try {
      expect((await renderSummary(structuredClone(base))).equals(one)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
    for (const over of [{ documentId: sha("other") }, { stateAsOf: new Date(0) }])
      expect((await renderSummary({ ...base, ...over })).equals(one)).toBe(false);
  });

  it("the trailer's /ID is the list's id; the dates are the state's; the producer is fixed", async () => {
    const { raw } = await read();
    expect(raw).toContain(`/ID [<${base.documentId}> <${base.documentId}>]`);
    expect(raw).toContain("(D:20261225081059Z)");
    expect(new Set(raw.match(/D:\d{14}/g))).toEqual(new Set(["D:20261225081059"]));
    expect(raw).toContain("<pdf:Producer>Levyrail</pdf:Producer>");
    expect(raw).toContain(`>Receipt ${ID}: summary</rdf:li>`);
  });

  it("is tagged: headings, column heads, the list, and the QR with its address as text", async () => {
    const { raw } = await read();
    const count = (t: string) => raw.match(new RegExp(`/S /${t}\\n`, "g"))?.length ?? 0;
    expect(["H1", "H2", "Table", "TH", "L", "LI", "Figure"].map(count)).toEqual([1, 5, 3, 8, 1, 4, 1]); // prettier-ignore
    expect(raw.match(/\/Scope \/Column/g)).toHaveLength(8);
    expect(raw).toContain(`/Alt (${URL_})`);
    expect(raw).toContain("/Lang (en)");
    expect(raw).toMatch(/\/Marked true/);
  });

  it("has no script, form, attachment, link or picture", async () => {
    const { raw } = await read();
    expect(raw).not.toMatch(/\/(JavaScript|JS|AcroForm|EmbeddedFile|Annots? |URI|Launch|OpenAction|XObject)\b/); // prettier-ignore
  });

  it("the QR scans as the public address; a receipt that is not public has none", async () => {
    const { data, size } = qrPixels(await renderSummary(base));
    expect(scan(data, size, size)?.data).toBe(URL_);
    const { raw, pages } = await read({ publicUrl: null });
    expect(raw).not.toContain("/Figure");
    expect(pages.flat().join("\n")).not.toContain("https://");
  });

  it("shows other scripts, and U+FFFD for what the font lacks or a reader could not see", async () => {
    const value = "Zażółć Đức Ελληνικά Кириллица 日 a\u202eb\u200bc\nd\u2028e\u0000";
    const { pages } = await read({ receipt: [{ label: "Target", value }] });
    expect(pages.flat()).toContain(
      "Zażółć Đức Ελληνικά Кириллица \uFFFD a\uFFFDb\uFFFDc d\uFFFDe\uFFFD",
    );
    // cut after 2000 characters, and it says so
    const long = await read({ receipt: [{ label: "Target", value: "x".repeat(50_000) }] });
    expect(long.pages.flat().filter((l) => /^(x+…?|…)$/.test(l)).join("")).toBe(`${"x".repeat(2000)}…`); // prettier-ignore
  });

  it("the longest result of a check stays on one line", async () => {
    const { pages } = await read({ checks: [{ check: "c".repeat(400), result: "No stored evidence", checkedAt: "24 Dec 2026, 21:40 UTC" }] }); // prettier-ignore
    expect(pages.flat()).toContain("No stored evidence");
  });

  it("the public address at the product's own host breaks after a slash", async () => {
    const id = URL_.slice(-22);
    const { pages } = await read({ publicUrl: `https://app.levyrail.com/r/${id}` });
    expect(pages.flat()).toContain("app.levyrail.com/r/");
  });

  it("a long table repeats its head, never splits a row, and ends with how many files are missing", async () => {
    const files = Array.from({ length: MAX_FILE_ROWS + 1_234 }, (_, i) => file(`evidence/c${String(i)}.json`)); // prettier-ignore
    const { pages, raw } = await read({ files });
    expect(pages.length).toBeGreaterThan(10);
    pages.forEach((p, i) => {
      expect(p.at(-1)).toContain(`Page ${String(i + 1)} of ${String(pages.length)}`);
      const rows = p.filter((l) => l.startsWith("evidence/"));
      if (rows.length === 0) return;
      expect(p).toContain("sha256");
      for (const r of rows) expect(p[p.indexOf(r) + 2]).toBe(sha(r));
    });
    expect(pages.flat()).toContain("And 1\u2009234 more files: manifest.json lists them all.");
    // the repeated heads are no part of the reading order
    expect(raw.match(/\/S \/TH\n/g)).toHaveLength(8);
  });

  it("one rule under each party; a signature line that does not fit is one wrapped text", async () => {
    const rules = async (lines: string[]) =>
      (await read({ confirmations: [{ party: "Agency", lines }] })).rules;
    expect(await rules(["a", "b", "c"])).toBe(await rules(["a"]));
    const long = await read({ signature: [{ text: "Signed ".repeat(20) }, { text: "kid", mono: true }] }); // prettier-ignore
    expect(long.pages.flat().filter((l) => l.startsWith("Signed")).length).toBeGreaterThan(1);
  });

  it("a text longer than its place is cut with a mark: nothing runs off a page, whatever the caller gives", async () => {
    const long = "W".repeat(3_000);
    const all = await read({
      title: long,
      receipt: [{ label: long, value: long }, { label: "Next", value: "row" }], // prettier-ignore
      checks: [{ check: long, result: long, checkedAt: long }],
      confirmations: [{ party: long, lines: [long, long] }],
      files: [file(long)],
    });
    expect(Math.max(...all.lowest)).toBeLessThan(842 - 72);
    // each of the ten long texts ends with the mark
    expect(all.pages.flat().filter((l) => l.endsWith("…"))).toHaveLength(10);
  });

  it("a piece may stand close to the one before it, on one line and wrapped", async () => {
    const signature = [{ text: "Signed (key" }, { text: "kid", mono: true }, { text: ").", close: true }]; // prettier-ignore
    expect((await read({ signature })).pages[0]?.join("|")).toContain("Signed (key |kid|).");
    const wide = await read({ signature: [{ text: "Signed ".repeat(20) }, ...signature.slice(1)] });
    expect(wide.pages[0]?.join("")).toContain("kid).");
    // the key keeps its own font on the next line, and what stands close to it stays with it
    expect(wide.pages[0]).toContain("kid");
    const last = await read({ signature: [{ text: "Signed" }, { text: "k".repeat(64), mono: true }, { text: "to ".repeat(35) }] }); // prettier-ignore
    expect(last.pages[0]).toContain(`${"k".repeat(64)} `);
    // an empty piece is no word: one space, not two
    const empty = await read({ signature: [{ text: "Signed" }, { text: " " }, { text: "here" }] });
    expect(empty.pages[0]).toContain("Signed here");
    // a key longer than a line has no line of its own: broken as any text, never past the edge
    const long = await read({ signature: [{ text: "Signed" }, { text: "k".repeat(300), mono: true }] }); // prettier-ignore
    expect(long.pages[0]?.filter((l) => /k{20}/.test(l)).length).toBeGreaterThan(1);
  });

  it("a verification has its own words: the status before a verdict, and what is not shown", async () => {
    const { pages } = await read({ status: "NO VERDICT", notShown: ["that x is y."] });
    const all = pages.flat();
    expect(all).toContain("NO VERDICT");
    expect(all).toContain("that x is y.");
    expect(all.join(" ")).not.toContain("that the action happened");
    expect((await read({})).pages.flat()).toContain("that the action happened at that time;");
    // a mark stands on the page of its text, also where the text has more lines than are left
    for (let n = 0; n < 40; n++) {
      const receipt = Array.from({ length: n }, () => ({ label: "Row", value: "v" }));
      const long = await read({ receipt, notShown: ["word ".repeat(60).trim()] });
      for (const page of long.pages) expect(page.at(-2)).not.toMatch(/^•/);
    }
  });

  it("a label of two lines has a row of two lines", async () => {
    const rows = (label: string) => read({ receipt: [{ label, value: "v" }, { label: "Next", value: "w" }] }); // prettier-ignore
    const [one, two] = [await rows("Cost"), await rows("Approved by the agency owner role at the time")]; // prettier-ignore
    expect((two.lowest[0] ?? 0) - (one.lowest[0] ?? 0)).toBeCloseTo(13, 1);
  });

  it("stacked marks stay in their line; two on a letter are kept", async () => {
    const value = `Đu\u031b\u0301c a${"\u0301".repeat(150)}b`;
    const { pages } = await read({ receipt: [{ label: "Target", value }] });
    // pdfkit places a mark as a piece of its own, so the pieces are read together
    const text = pages.flat().join("").normalize("NFD");
    expect(text.match(/\u0301/g)).toHaveLength(3);
    expect(text).toContain("\uFFFDb");
  });

  it("times and sizes end at the right of their column", async () => {
    const at = async (size: string) => {
      const { pages, xs } = await read({ files: [file("README.txt", size)] });
      return xs[0]?.[pages[0]?.indexOf(formatSize(size)) ?? -1] ?? 0;
    };
    expect(await at("1")).toBeGreaterThan((await at("26214400")) + 20);
  });

  it("refuses what is no id, status, hash or size, by a rejection", async () => {
    const bad: Partial<PackSummary>[] = [
      { receiptId: "x".repeat(300) },
      { status: "verified" },
      { status: "  " },
      { files: [{ path: "a", size: "1", sha256: "ab" }] },
      { files: [file("a", "1".repeat(12))] },
      { publicUrl: `https://x.example/${"a".repeat(3_000)}` },
    ];
    for (const over of bad) await expect(renderSummary({ ...base, ...over })).rejects.toThrow(RangeError); // prettier-ignore
  });

  it("a heading, or a table's head, never ends a page, and nothing but the footer is in the bottom margin", async () => {
    const heads = ["Receipt", "Checks", "Confirmations", "Files in this pack", "What this summary does not show", "Checked at", "State", "sha256"]; // prettier-ignore
    for (let n = 0; n < 60; n++) {
      // rows of 17 and 20 points, so that each heading meets the end of a page at many heights
      const receipt = Array.from({ length: n % 20 }, () => ({ label: "Row", value: "v" }));
      const lines = Array.from({ length: 12 + (n % 7) }, () => "Confirmed by the agency");
      const { pages, lowest } = await read({
        receipt,
        confirmations: [{ party: "Agency", lines }],
      });
      for (const p of pages) expect(heads).not.toContain(p.at(-2));
      expect(Math.max(...lowest)).toBeLessThan(842 - 72);
      expect(Math.max(...lowest)).toBeGreaterThan(600);
    }
  }, 60_000);

  it("a receipt with no check says so; an id that is not a hash is refused", async () => {
    expect((await read({ checks: [], status: "NOT_CHECKED" })).pages.flat()).toContain("None");
    await expect(renderSummary({ ...base, documentId: "x" })).rejects.toThrow(
      "documentId is 64 hex",
    );
  });
});

it("times are UTC with the year; sizes are grouped, and never a number", () => {
  expect(formatTime(new Date("2026-01-04T23:05:00+02:00"))).toBe("4 Jan 2026, 21:05 UTC");
  expect(() => formatTime(new Date("x"))).toThrow("not a time");
  expect(["0", "999", "4812", "26214400"].map(formatSize)).toEqual(["0", "999", "4\u2009812", "26\u2009214\u2009400"]); // prettier-ignore
  for (const bad of ["", "-1", "1.5", "01"]) expect(() => formatSize(bad)).toThrow("not a size");
});
