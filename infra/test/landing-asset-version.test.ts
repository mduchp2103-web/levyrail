// Every page links its stylesheets with their version, the first 10 hex of the file's SHA-256
// (maintainer's yes, ops #5 8095911316): a deploy that changes styles.css or tokens.css changes the
// link, so neither the Cloudflare edge nor a visitor's browser serves the old file beside the new
// page. infra/landing/data/render-assets.py --write sets them. Two-tenant data: N/A (static files).
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const dir = resolve(import.meta.dirname, "../landing/public");
const read = (name: string) => readFileSync(resolve(dir, name));
const pages = readdirSync(dir).filter((f) => f.endsWith(".html"));
const version = (name: string) =>
  createHash("sha256").update(read(name)).digest("hex").slice(0, 10);

describe("stylesheet links carry the file's version", () => {
  it.each(pages)("%s", (page) => {
    const html = read(page).toString("utf8");
    const links = [...html.matchAll(/<link rel="stylesheet" href="([^"]+)"/g)].map((m) => m[1]);
    expect(links.length, page).toBeGreaterThan(0);
    for (const href of links) {
      const m = /^\/(styles|tokens)\.css\?v=([0-9a-f]{10})$/.exec(href ?? "");
      expect(m, `${page}: ${href}`).not.toBeNull();
      expect(m?.[2], `${page}: ${href}`).toBe(version(`${m?.[1]}.css`));
    }
    expect(html, page).toContain(`href="/styles.css?v=${version("styles.css")}"`);
  });

  it("no page links a stylesheet without its version", () => {
    for (const page of pages)
      expect(read(page).toString("utf8"), page).not.toMatch(/href="\/(styles|tokens)\.css"/);
  });
});
