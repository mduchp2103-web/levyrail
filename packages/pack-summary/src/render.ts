import { readFileSync } from "node:fs";
import PDFDocument from "pdfkit";
import qrcode from "qrcode-generator";
import { formatSize, formatTime } from "./format.js";

/** What the summary shows. Every text is ready to print: the words come from the receipt page's maps. */
export interface PackSummary {
  readonly receiptId: string;
  /** The PDF's `/ID` (ADR-034 §4.3): 64 hex, the sha256 of the list without the summary. */
  readonly documentId: string;
  /** The newest of the receipt's own times, never a build time. */
  readonly stateAsOf: Date;
  readonly title: string;
  readonly status: string;
  /** "Signed by Levyrail · key …" or "Not signed", then the version: pieces of one line, the kid in mono. */
  readonly signature: readonly { readonly text: string; readonly mono?: boolean; /** No space before it. */ readonly close?: boolean }[]; // prettier-ignore
  /** The public page, when the receipt is public: a QR and its address. */
  readonly publicUrl: string | null;
  readonly receipt: readonly { readonly label: string; readonly value: string; readonly mono?: boolean }[]; // prettier-ignore
  readonly checks: readonly { readonly check: string; readonly result: string; readonly checkedAt: string }[]; // prettier-ignore
  /** Per party its lines, the newest first; none reads "None". */
  readonly confirmations: readonly { readonly party: string; readonly lines: readonly string[] }[];
  /** The list's entries but the summary, in its order; a withheld file has neither size nor hash. */
  readonly files: readonly { readonly path: string; readonly size: string | null; readonly sha256: string | null }[]; // prettier-ignore
  /** What this summary does not show, one line each; without it, the lines of an action's receipt. */
  readonly notShown?: readonly string[];
  /** The last line, assembled from what the pack holds (template §2, item 8). */
  readonly proof: string;
}

const COPY = "This summary is a copy. The proof is in the signed files of this pack.";
const NOTE =
  "manifest.json lists this summary and manifest.jws signs that list, so this summary cannot hold their hashes. It does not list itself.";
const NOT_SHOWN = [
  "that the receipt is true;",
  "that the action happened at that time;",
  "that no receipt was left out;",
  "that nothing changed after the time in the footer.",
];
/** A longer table ends with a line that says how many are missing: `manifest.json` lists them all. */
export const MAX_FILE_ROWS = 500;
/** A longer value is cut, and says so: the value itself is in `receipt.json`. */
const MAX_TEXT = 2_000;
/** Nor is a text ever taller than this, so that a row always fits on a page of its own. */
const MAX_LINES = 40;
const MAX_TITLE_LINES = 4;

const [PAGE_W, PAGE_H] = [595, 842];
const LEFT = 48;
const TOP = 48;
const WIDTH = 499;
const BOTTOM = PAGE_H - 72;
const QR = 88;

type Face = "sans" | "bold" | "mono";
interface Type {
  readonly face: Face;
  readonly size: number;
  readonly line: number;
}
const BODY: Type = { face: "sans", size: 9.5, line: 13 };
const LABEL: Type = { ...BODY, face: "bold" };
const CELL: Type = { face: "sans", size: 9, line: 12 };
const HEAD: Type = { face: "bold", size: 8, line: 11 };
const MONO: Type = { face: "mono", size: 7.5, line: 10 };
/** How far under the top of a body line its letters stand. */
const BASELINE = 10.2;
const NOTES: Type = { face: "sans", size: 8, line: 11 };
const FOOT: Type = { face: "sans", size: 7.5, line: 10 };
const H1: Type = { face: "bold", size: 18, line: 22 };
const H2: Type = { face: "bold", size: 11, line: 14 };
const FIRST: Type = { face: "bold", size: 10, line: 14 };

const font = (name: string): Buffer => readFileSync(new URL(`../fonts/${name}`, import.meta.url));
let loaded: Readonly<Record<Face, Buffer>> | undefined;
const fonts = (): Readonly<Record<Face, Buffer>> =>
  (loaded ??= {
    sans: font("NotoSans-Regular.ttf"),
    bold: font("NotoSans-Bold.ttf"),
    mono: font("NotoSansMono-Regular.ttf"),
  });

/** The parts of pdfkit 0.21.0 that its published types do not name; the pin is exact for `_id`,
 * and the test of the trailer's `/ID` fails when an upgrade drops it. */
interface Tagged {
  _id: Buffer;
  _font: { font?: { hasGlyphForCodePoint(c: number): boolean } };
  markStructureContent(tag: string): PDFKit.PDFStructureContent;
}
type Element = PDFKit.PDFStructureElement;

interface Cell {
  readonly text: readonly string[];
  readonly type: Type;
  readonly x: number;
  readonly width: number;
  readonly right?: boolean;
  readonly center?: boolean;
}

/** One table column: where it starts in the text column, and the width its text may use. */
interface Column {
  readonly head: string;
  readonly x: number;
  readonly width: number;
  readonly right?: boolean;
}

/** What has one form, and is drawn on one line without a limit, is refused in any other. */
const refuse = (s: PackSummary): void => {
  const bad = (what: string) => new RangeError(what);
  if (!/^[0-9a-f]{64}$/.test(s.documentId)) throw bad("documentId is 64 hex");
  if (!/^[0-9a-f-]{36}$/.test(s.receiptId)) throw bad("receiptId is an id");
  if (!/^[A-Z_]+( [A-Z_]+)*$/.test(s.status) || s.status.length > 20)
    throw bad("status is a short code");
  if ((s.publicUrl ?? "").length > 300) throw bad("publicUrl is too long");
  for (const f of s.files)
    if ((f.sha256 !== null && !/^[0-9a-f]{64}$/.test(f.sha256)) || (f.size ?? "").length > 9)
      throw bad("a file's hash or size is not one");
};

class Page {
  readonly doc: PDFKit.PDFDocument;
  readonly root: Element;
  y = TOP;
  private readonly out: Buffer[] = [];
  private readonly done: Promise<Buffer>;

  constructor(private readonly s: PackSummary) {
    refuse(s);
    this.doc = new PDFDocument({
      size: [PAGE_W, PAGE_H],
      margin: 0,
      bufferPages: true,
      tagged: true,
      lang: "en",
      displayTitle: true,
      pdfVersion: "1.7",
      // The empty name keeps pdfkit from reading its own Helvetica.
      font: "",
      info: {
        Title: `Receipt ${s.receiptId}: summary`,
        Producer: "Levyrail",
        Creator: "Levyrail",
        CreationDate: s.stateAsOf,
        ModDate: s.stateAsOf,
      },
    });
    (this.doc as unknown as Tagged)._id = Buffer.from(s.documentId, "hex");
    for (const [name, data] of Object.entries(fonts())) this.doc.registerFont(name, data);
    this.root = this.doc.struct("Document");
    this.doc.on("data", (b: Buffer) => this.out.push(b));
    this.done = new Promise((resolve, reject) => {
      this.doc.on("end", () => {
        resolve(Buffer.concat(this.out));
      });
      this.doc.on("error", reject);
    });
  }

  use(t: Type): void {
    this.doc.font(t.face).fontSize(t.size);
  }

  /** Text a page can show: one line, and U+FFFD for what the font lacks or a reader would not see. */
  clean(text: string, t: Type): string {
    this.use(t);
    const has = (this.doc as unknown as Tagged)._font.font;
    // Two marks on a letter are writing; a stack of them would be drawn over the lines above.
    const one = text
      .replace(/[ \t\r\n]+/gu, " ")
      .trim()
      .replace(/(\p{M}{2})\p{M}+/gu, "$1\uFFFD");
    const all = Array.from(one);
    const kept = all.length > MAX_TEXT ? [...all.slice(0, MAX_TEXT), "…"] : all;
    return kept
      .map((c) =>
        /[\p{C}\p{Zl}\p{Zp}]/u.test(c) || has?.hasGlyphForCodePoint(c.codePointAt(0) ?? 0) !== true
          ? "\uFFFD"
          : c,
      ) // prettier-ignore
      .join("");
  }

  /** Lines of at most `width`: broken at spaces, and inside a word only when it is longer than a line. */
  wrap(raw: string, t: Type, width: number, max = MAX_LINES): string[] {
    const text = this.clean(raw, t);
    const fits = (x: string): boolean => this.doc.widthOfString(x) <= width;
    const lines: string[] = [];
    let line = "";
    for (const word of text.split(" ")) {
      const next = line === "" ? word : `${line} ${word}`;
      if (fits(next)) {
        line = next;
        continue;
      }
      if (line !== "") lines.push(line);
      line = "";
      for (const c of word) {
        if (line !== "" && !fits(line + c)) {
          lines.push(line);
          line = "";
        }
        line += c;
      }
    }
    lines.push(line);
    if (lines.length <= max) return lines;
    let last = lines[max - 1] ?? "";
    while (!fits(`${last}…`)) last = Array.from(last).slice(0, -1).join("");
    return [...lines.slice(0, max - 1), `${last}…`];
  }

  private lines(c: Cell, y: number): void {
    this.use(c.type);
    const lead = (c.type.line - this.doc.currentLineHeight()) / 2;
    c.text.forEach((text, i) => {
      const free = c.width - this.doc.widthOfString(text);
      const x = LEFT + c.x + (c.right === true ? free : c.center === true ? free / 2 : 0);
      this.doc.text(text, x, y + i * c.type.line + lead, { lineBreak: false });
    });
  }

  /** Pieces of one text, each in its own font, one after the other on one baseline; broken at spaces. */
  pieces(all: PackSummary["signature"], x: number, width: number): void {
    this.use(BODY);
    const gap = this.doc.widthOfString(" ");
    interface Run { type: Type; text: string; width: number } // prettier-ignore
    // What is never parted: a word, with the piece that stands close to it.
    const atoms: Run[][] = [];
    for (const r of all) {
      if (r.text.trim() === "") continue;
      const type = r.mono === true ? MONO : BODY;
      this.clean(r.text, type)
        .split(" ")
        .forEach((text, i) => {
          // prettier-ignore
          const run = { type, text, width: this.doc.widthOfString(text) };
          const before = i === 0 && r.close === true ? atoms.at(-1) : undefined;
          if (before === undefined) atoms.push([run]);
          else before.push(run);
        });
    }
    const widthOf = (a: readonly Run[]): number => a.reduce((n, r) => n + r.width, 0);
    const rows: Run[][][] = [[]];
    let used = 0;
    for (const a of atoms) {
      if (used > 0 && used + gap + widthOf(a) > width) {
        rows.push([]);
        used = 0;
      }
      rows.at(-1)?.push(a);
      used += (used > 0 ? gap : 0) + widthOf(a);
    }
    if (rows.length > MAX_LINES || atoms.some((a) => widthOf(a) > width)) {
      const text = atoms.map((a) => a.map((r) => r.text).join("")).join(" ");
      this.block(this.root, "P", text, BODY, { x, width });
      return;
    }
    this.mark(this.root, "P", () => {
      rows.forEach((row, n) => {
        let left = LEFT + x;
        // Words of one font are one text. A space belongs to the text before it, so that it is there
        // when the line is copied; it is as wide after a key as after a word.
        const runs: Run[] = [];
        row.forEach((atom, i) => {
          atom.forEach((r, k) => {
            const space = i < row.length - 1 && k === atom.length - 1;
            const last = runs.at(-1);
            const [text, w] = [r.text + (space ? " " : ""), r.width + (space ? gap : 0)];
            if (last?.type === r.type)
              runs[runs.length - 1] = { type: r.type, text: last.text + text, width: last.width + w }; // prettier-ignore
            else runs.push({ type: r.type, text, width: w });
          });
        });
        for (const r of runs) {
          this.use(r.type);
          this.doc.text(r.text, left, this.y + n * BODY.line + BASELINE, { lineBreak: false, baseline: "alphabetic" }); // prettier-ignore
          left += r.width;
        }
      });
    });
    this.y += rows.length * BODY.line;
  }

  /** Draws under a tag and puts it in the reading order under `parent`. */
  mark(parent: Element, tag: string, draw: () => void, options: object = {}): void {
    const content = (this.doc as unknown as Tagged).markStructureContent(tag);
    draw();
    this.doc.endMarkedContent();
    parent.add(this.doc.struct(tag, options, [content]));
  }

  artifact(draw: () => void): void {
    this.doc.markContent("Artifact");
    draw();
    this.doc.endMarkedContent();
  }

  rule(y: number, width: number, colour: string): void {
    this.artifact(() => {
      this.doc.lineWidth(width).moveTo(LEFT, y).lineTo(LEFT + WIDTH, y).stroke(colour); // prettier-ignore
    });
  }

  /** A new page unless `height` still fits. True: it is a new one. */
  room(height: number): boolean {
    if (this.y + height <= BOTTOM) return false;
    this.doc.addPage();
    this.y = TOP;
    return true;
  }

  block(
    parent: Element,
    tag: string,
    raw: string,
    t: Type,
    o: { x?: number; width?: number; center?: boolean; max?: number } = {},
  ): void {
    // prettier-ignore
    const x = o.x ?? 0;
    const width = o.width ?? WIDTH - x;
    const text = this.wrap(raw, t, width, o.max);
    this.room(text.length * t.line);
    this.mark(parent, tag, () => {
      this.lines({ text, type: t, x, width, center: o.center === true }, this.y);
    });
    this.y += text.length * t.line;
  }

  /** A section's heading, which moves to the next page with the first `next` points under it. */
  heading(text: string, next: number): void {
    if (!this.room(20 + H2.line + 6 + next)) this.y += 20;
    this.block(this.root, "H2", text, H2);
    this.y += 6;
  }

  /** Rows that never split; the lines of a `joined` row and the one before it belong together. Under a head that is repeated on each page (there as an artifact). */
  table(
    title: string,
    columns: readonly Column[],
    rows: readonly (readonly Omit<Cell, "x" | "width" | "right" | "center">[])[],
    joined: readonly boolean[] = [],
  ): void {
    const pads = rows.map((_, i) => ({
      top: joined[i] === true ? 0 : 4,
      bottom: joined[i + 1] === true ? 0 : 4,
    }));
    const heightOf = (r: (typeof rows)[number], i: number) =>
      (pads[i]?.top ?? 4) + Math.max(...r.map((c) => c.text.length * c.type.line)) + (pads[i]?.bottom ?? 4); // prettier-ignore
    const cells = (r: (typeof rows)[number]): Cell[] =>
      r.map((c, i) => ({ ...c, x: 0, width: 0, ...columns[i] }));
    const head = cells(columns.map((c) => ({ text: [c.head], type: HEAD })));
    const HEAD_H = HEAD.line + 6;
    this.heading(title, HEAD_H + rows.slice(0, 2).reduce((n, r, i) => n + heightOf(r, i), 0));
    const table = this.doc.struct("Table");
    const first = this.doc.struct("TR");
    for (const c of head)
      this.mark(first, "TH", () => { this.lines(c, this.y + 3); }, { scope: "Column" }); // prettier-ignore
    first.end();
    table.add(first);
    this.y += HEAD_H;
    this.rule(this.y, 0.75, "#000000");
    for (const [i, r] of rows.entries()) {
      const height = heightOf(r, i);
      if (this.room(height)) {
        this.artifact(() => {
          for (const c of head) this.lines(c, this.y + 3);
        });
        this.y += HEAD_H;
        this.rule(this.y, 0.75, "#000000");
      }
      const row = this.doc.struct("TR");
      for (const c of cells(r)) this.mark(row, "TD", () => { this.lines(c, this.y + (pads[i]?.top ?? 4)); }); // prettier-ignore
      row.end();
      table.add(row);
      this.y += height;
      if (joined[i + 1] !== true) this.rule(this.y, 0.5, "#999999");
    }
    table.end();
    this.root.add(table);
  }

  async end(): Promise<Buffer> {
    this.root.end();
    this.doc.addStructure(this.root);
    const { count } = this.doc.bufferedPageRange();
    const about = `Receipt ${this.s.receiptId} · State as of ${formatTime(this.s.stateAsOf)}`;
    for (let i = 0; i < count; i++) {
      this.doc.switchToPage(i);
      const text = [this.clean(`${about} · Page ${String(i + 1)} of ${String(count)}`, FOOT)];
      this.artifact(() => {
        this.lines({ text, type: FOOT, x: 0, width: WIDTH }, BOTTOM + 14);
      });
    }
    this.doc.end();
    return this.done;
  }
}

/** Error correction M and four quiet modules, as one path of squares in `QR` points. */
const drawQr = (p: Page, url: string, x: number, y: number): void => {
  const code = qrcode(0, "M");
  code.addData(url, "Byte");
  code.make();
  const n = code.getModuleCount();
  const side = QR / (n + 8);
  for (let r = 0; r < n; r++)
    for (let c = 0; c < n; c++)
      if (code.isDark(r, c)) p.doc.rect(x + (c + 4) * side, y + (r + 4) * side, side, side);
  p.doc.fill("#000000");
};

/** The box, the title with its status and signature, and the QR beside them (template §2, items 1 to 3). */
const drawTop = (p: Page, s: PackSummary): void => {
  p.artifact(() =>
    p.doc
      .lineWidth(0.75)
      .rect(LEFT, p.y, WIDTH, FIRST.line + 16)
      .stroke("#000000"),
  );
  p.y += 8;
  p.block(p.root, "P", COPY, FIRST, { x: 8, width: WIDTH - 16 });
  p.y += 8 + 16;
  const top = p.y;
  const width = s.publicUrl === null ? WIDTH : WIDTH - QR - 16;
  p.block(p.root, "H1", s.title, H1, { width, max: MAX_TITLE_LINES });
  p.y += 6;
  p.use(LABEL);
  const status = p.clean(s.status, LABEL);
  const box = p.doc.widthOfString(status) + 8;
  p.artifact(() => p.doc.lineWidth(0.75).rect(LEFT, p.y, box, BODY.line).stroke("#000000"));
  const line = p.y;
  p.block(p.root, "P", status, LABEL, { x: 4, width: box });
  p.y = line;
  p.pieces(s.signature, box + 6, width - box - 6);
  if (s.publicUrl === null) return;
  const url = s.publicUrl;
  const x = WIDTH - QR;
  const after = p.y;
  p.mark(p.root, "Figure", () => { drawQr(p, url, LEFT + x, top); }, { alt: url, bbox: [LEFT + x, top, LEFT + x + QR, top + QR] }); // prettier-ignore
  p.y = top + QR;
  // The code holds the whole address; under it, without its scheme, it breaks more cleanly.
  p.block(p.root, "P", url.replace(/^https:\/\//, ""), MONO, { x, width: QR, center: true });
  p.y = Math.max(after, p.y);
};

const drawReceipt = (p: Page, s: PackSummary): void => {
  const rows = s.receipt.map((r) => {
    const type = r.mono === true ? { ...MONO, line: BODY.line } : BODY;
    return {
      r,
      type,
      text: p.wrap(r.value, type, WIDTH - 150),
      label: p.wrap(r.label, LABEL, 144),
    };
  });
  const height = (r: (typeof rows)[number]) =>
    Math.max(r.label.length, r.text.length) * BODY.line + 4;
  p.heading("Receipt", rows.slice(0, 2).reduce((n, r) => n + height(r), 0)); // prettier-ignore
  for (const r of rows) {
    p.room(height(r));
    const y = p.y;
    p.block(p.root, "P", r.r.label, LABEL, { width: 144 });
    p.y = y;
    p.block(p.root, "P", r.r.value, r.type, { x: 150 });
    p.y = y + height(r);
  }
};

const drawTables = (p: Page, s: PackSummary): void => {
  p.table(
    "Checks",
    [
      { head: "Check", x: 0, width: 271 },
      { head: "Result", x: 277, width: 96 },
      { head: "Checked at", x: 379, width: 120, right: true },
    ],
    (s.checks.length === 0 ? [{ check: "None", result: "", checkedAt: "" }] : s.checks).map((c) => [
      { text: p.wrap(c.check, BODY, 271), type: BODY },
      { text: p.wrap(c.result, BODY, 96), type: BODY },
      { text: p.wrap(c.checkedAt, BODY, 120), type: BODY },
    ]),
  );
  const states = s.confirmations.flatMap(({ party, lines }) =>
    (lines.length === 0 ? ["None"] : lines).map((line, i) => ({ party, line, i })),
  );
  p.table(
    "Confirmations",
    [
      { head: "Party", x: 0, width: 74 },
      { head: "State", x: 80, width: 419 },
    ],
    // One row per state, so that a long history still breaks between its lines; one rule per party.
    states.map(({ party, line, i }) => {
      const type = i === 0 ? BODY : CELL;
      return [
        { text: p.wrap(i === 0 ? party : "", BODY, 74), type: BODY },
        { text: p.wrap(line, type, 419), type },
      ];
    }),
    states.map(({ i }) => i > 0),
  );
  const shown = s.files.slice(0, MAX_FILE_ROWS);
  p.table(
    "Files in this pack",
    [
      { head: "File", x: 0, width: 129 },
      { head: "Bytes", x: 135, width: 52, right: true },
      { head: "sha256", x: 199, width: 300 },
    ],
    shown.map((f) => [
      { text: p.wrap(f.path, MONO, 129), type: MONO },
      { text: [f.size === null ? "–" : formatSize(f.size)], type: CELL },
      f.sha256 === null
        ? { text: ["Withheld from this pack"], type: CELL }
        : { text: [f.sha256], type: MONO },
    ]),
  );
  p.y += 6;
  if (s.files.length > shown.length) {
    p.block(p.root, "P", `And ${formatSize(String(s.files.length - shown.length))} more files: manifest.json lists them all.`, NOTES); // prettier-ignore
    p.y += NOTES.line;
  }
  p.block(p.root, "P", NOTE, NOTES);
};

const drawLimits = (p: Page, s: PackSummary): void => {
  p.heading("What this summary does not show", 2 * BODY.line);
  const list = p.doc.struct("L");
  for (const text of s.notShown ?? NOT_SHOWN) {
    p.room(p.wrap(text, BODY, WIDTH - 12).length * BODY.line);
    const item = p.doc.struct("LI");
    const y = p.y;
    p.block(item, "Lbl", "•", BODY, { width: 10 });
    p.y = y;
    p.block(item, "LBody", text, BODY, { x: 12 });
    item.end();
    list.add(item);
  }
  list.end();
  p.root.add(list);
  p.y += 6;
  p.block(p.root, "P", s.proof, BODY);
};

/** `summary.pdf` (docs/design/pdf/summary-pdf.md). The same summary gives the same bytes. */
export const renderSummary = async (s: PackSummary): Promise<Buffer> => {
  const p = new Page(s);
  drawTop(p, s);
  drawReceipt(p, s);
  drawTables(p, s);
  drawLimits(p, s);
  return p.end();
};
