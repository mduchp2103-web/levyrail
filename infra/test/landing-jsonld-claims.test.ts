// The index's JSON-LD description makes no stronger claim than the page: verification only
// where Levyrail can read the result back (C9 nit on #1895, claims audit F16).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const html = readFileSync(join(__dirname, "..", "landing", "public", "index.html"), "utf8");

describe("index JSON-LD description", () => {
  it("hedges verification like the hero does", () => {
    const ld = html.split('<script type="application/ld+json">')[1]?.split("</script>")[0] ?? "";
    const app = (JSON.parse(ld) as { "@graph": { "@type": string; description?: string }[] })[
      "@graph"
    ].find((n) => n["@type"] === "SoftwareApplication");
    expect(app?.description).toContain("verified where Levyrail can read the result back");
    expect(app?.description).not.toMatch(/verified proof/i);
  });
});
