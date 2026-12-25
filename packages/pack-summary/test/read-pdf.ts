import { inflateSync } from "node:zlib";

/** What a reader sees of a PDF that pdfkit wrote: each page's lines, through the fonts' own Unicode maps. */
export const readPdf = (
  pdf: Buffer,
): {
  readonly raw: string;
  readonly pages: string[][];
  readonly lowest: number[];
  readonly rules: number;
  readonly xs: number[][];
} => {
  const raw = pdf.toString("latin1");
  const objects = new Map<string, { dict: string; body: string }>();
  for (const m of raw.matchAll(/(\d+) 0 obj\n([\s\S]*?)\nendobj/g)) {
    const [, id = "", all = ""] = m;
    const at = all.indexOf("stream\n");
    const dict = at === -1 ? all : all.slice(0, at);
    const data = Buffer.from(all.slice(at + 7, all.lastIndexOf("\nendstream")), "latin1");
    const body = at === -1 ? "" : dict.includes("FlateDecode") ? inflateSync(data) : data;
    objects.set(id, { dict, body: body.toString("latin1") });
  }
  const ref = (dict: string, key: string): string =>
    new RegExp(`/${key} (\\d+) 0 R`).exec(dict)?.[1] ?? "";
  const maps = new Map<string, string[]>();
  for (const [id, o] of objects) {
    const map = objects.get(ref(o.dict, "ToUnicode"))?.body;
    if (map === undefined) continue;
    const chars: string[] = [];
    for (const range of map.matchAll(/<([0-9a-f]+)> <[0-9a-f]+> \[([^\]]*)\]/g))
      [...(range[2] ?? "").matchAll(/<([0-9a-f ]+)>/g)].forEach((g, i) => {
        chars[parseInt(range[1] ?? "", 16) + i] = Buffer.from((g[1] ?? "").replaceAll(" ", ""), "hex").swap16().toString("utf16le"); // prettier-ignore
      });
    maps.set(id, chars);
  }
  const pages = [...objects.values()]
    .filter((o) => /\/Type \/Page\n/.test(o.dict))
    .map((page) => {
      const names = new Map(
        [...(objects.get(ref(page.dict, "Resources"))?.dict ?? page.dict).matchAll(/\/(F\d+) (\d+) 0 R/g)].map((m) => [m[1], m[2] ?? ""]), // prettier-ignore
      );
      const lines: string[] = [];
      let chars: string[] = [];
      for (const op of (objects.get(ref(page.dict, "Contents"))?.body ?? "").matchAll(
        /\/(F\d+) [\d.]+ Tf|\[([^\]]*)\] TJ/g,
      )) {
        // prettier-ignore
        if (op[1] !== undefined) chars = maps.get(names.get(op[1]) ?? "") ?? [];
        else
          lines.push(
            [...(op[2] ?? "").matchAll(/<([0-9a-f]*)>/g)]
              .flatMap((h) => (h[1] ?? "").match(/.{4}/g) ?? [])
              .map((g) => chars[parseInt(g, 16)] ?? "?")
              .join(""),
          );
      }
      return lines;
    });
  // Per page, how far down its text goes but the last line's (the footer), in points from the top.
  const lowest = [...objects.values()]
    .filter((o) => /\/Type \/Page\n/.test(o.dict))
    .map((page) => {
      const body = objects.get(ref(page.dict, "Contents"))?.body ?? "";
      const ys = [...body.matchAll(/1 0 0 1 [\d.]+ ([\d.]+) Tm/g)].map((m) => Number(m[1]));
      return 842 - Math.min(...ys.slice(0, -1));
    });
  const bodies = [...objects.values()].map((o) => o.body).join("\n");
  // Per page, where each text starts, in the order of its lines.
  const xs = [...objects.values()]
    .filter((o) => /\/Type \/Page\n/.test(o.dict))
    .map(
      (page) =>
      [...(objects.get(ref(page.dict, "Contents"))?.body ?? "").matchAll(/1 0 0 1 ([\d.]+) [\d.-]+ Tm/g)].map((m) => Number(m[1])), // prettier-ignore
    );
  return { raw, pages, lowest, xs, rules: bodies.match(/\bl\n(?:[^\n]*\n)*?S\n/g)?.length ?? 0 };
};

/** The squares of the first page's QR, as pixels for a scanner. */
export const qrPixels = (pdf: Buffer, scale = 4) => {
  const raw = [...pdf.toString("latin1").matchAll(/stream\n([\s\S]*?)\nendstream/g)]
    .map((m) => {
      try {
        return inflateSync(Buffer.from(m[1] ?? "", "latin1")).toString("latin1");
      } catch {
        return "";
      }
    })
    .find((s) => s.includes(" re\n"));
  const all = [...(raw ?? "").matchAll(/([\d.]+) ([\d.]+) ([\d.]+) ([\d.]+) re/g)].map((m) => m.slice(1).map(Number)); // prettier-ignore
  const squares = all.filter(([, , w, h]) => w === h);
  const side = squares[0]?.[2] ?? 1;
  const n = Math.round(88 / side);
  const [x0, y0] = [0, 1].map((i) => Math.min(...squares.map((s) => s[i] ?? 0)) - 4 * side);
  const size = n * scale;
  const data = new Uint8ClampedArray(size * size * 4).fill(255);
  for (const [x = 0, y = 0] of squares)
    for (let dy = 0; dy < scale; dy++)
      for (let dx = 0; dx < scale; dx++) {
        const px = Math.round((x - (x0 ?? 0)) / side) * scale + dx;
        const py = Math.round((y - (y0 ?? 0)) / side) * scale + dy;
        data.fill(0, (py * size + px) * 4, (py * size + px) * 4 + 3);
      }
  return { data, size };
};
