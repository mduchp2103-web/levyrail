import { XMLParser } from "fast-xml-parser";
import { type HTMLElement, parse } from "node-html-parser";
import { extractText } from "unpdf";

export type SourceFormat = "html" | "pdf" | "rss" | "atom";

/** Trim lines, drop empty ones, collapse inner whitespace. */
export const tidy = (text: string): string =>
  text
    .split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter((l) => l.length > 0)
    .join("\n");

const BOILERPLATE = [
  "script",
  "style",
  "noscript",
  "template",
  "svg",
  "nav",
  "header",
  "footer",
  "aside",
  "form",
  "iframe",
  "[role=navigation]",
  "[role=banner]",
  "[role=contentinfo]",
  "[aria-hidden=true]",
].join(",");

const MAIN = ["main", "[role=main]", "article", "#content", "#main-content", ".content"];

/** Main readable text of an HTML page: boilerplate (scripts, menus, footers) removed. */
export function htmlToText(html: string): string {
  const root = parse(html, { comment: false });
  for (const el of root.querySelectorAll(BOILERPLATE)) el.remove();
  const body: HTMLElement = root.querySelector("body") ?? root;
  const main = MAIN.map((s) => body.querySelector(s)).find((el) => el !== null) ?? body;
  return tidy(main.structuredText);
}

export async function pdfToText(data: Uint8Array): Promise<string> {
  const { text } = await extractText(data, { mergePages: true });
  return tidy(text);
}

type XmlNode = Record<string, unknown>;
const asArray = (v: unknown): unknown[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
const str = (v: unknown): string =>
  typeof v === "string"
    ? v
    : typeof v === "number"
      ? String(v)
      : typeof v === "object" && v !== null && "#text" in v
        ? str((v as XmlNode)["#text"])
        : "";

/** One line per feed item: "date | title | link". Works for RSS 2.0 and Atom. */
export function feedToText(xml: string): string {
  const doc = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "@" }).parse(
    xml,
  ) as XmlNode;
  const rss = doc.rss as XmlNode | undefined;
  const channel = rss?.channel as XmlNode | undefined;
  const lines: string[] = [];
  if (channel !== undefined) {
    for (const item of asArray(channel.item) as XmlNode[]) {
      lines.push([str(item.pubDate), str(item.title), str(item.link)].join(" | "));
    }
  }
  const feed = doc.feed as XmlNode | undefined;
  if (feed !== undefined) {
    for (const entry of asArray(feed.entry) as XmlNode[]) {
      const links = asArray(entry.link) as XmlNode[];
      const href = links.map((l) => str(l["@href"])).find((h) => h !== "") ?? "";
      lines.push([str(entry.updated) || str(entry.published), str(entry.title), href].join(" | "));
    }
  }
  return tidy(lines.join("\n"));
}

/** Normalised text of a fetched document, by the format declared in the catalog. */
export async function toText(format: SourceFormat, body: Buffer): Promise<string> {
  switch (format) {
    case "pdf":
      return pdfToText(new Uint8Array(body));
    case "rss":
    case "atom":
      return feedToText(body.toString("utf8"));
    default:
      return htmlToText(body.toString("utf8"));
  }
}
