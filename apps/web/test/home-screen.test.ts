// Đức 7619947422 item 3, 7620053305: the dashboard saved to a phone's home screen shows the
// Levyrail logo (not a letter) and the short name "LR Dashboard", and opens as an app of its own
// (Đức #278 7626411084, after C7's point on iOS cookies on #1295: he tests sign-in on 14/12).
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const WEB = join(dirname(fileURLToPath(import.meta.url)), "..");
const file = (path: string) => readFileSync(join(WEB, path), "utf8");
const html = file("index.html");
const meta = (name: string) =>
  new RegExp(`<meta name="${name}" content="([^"]*)" />`).exec(html)?.[1];

/** Width, height and colour type of a PNG (IHDR); colour type 2 is RGB with no alpha. */
function png(path: string): { width: number; height: number; colourType: number } {
  const b = readFileSync(join(WEB, "public", path));
  expect(b.subarray(1, 4).toString("ascii")).toBe("PNG");
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20), colourType: b[25] ?? -1 };
}

describe("the dashboard on a phone's home screen", () => {
  it("the page names the icon, the manifest and the short name", () => {
    expect(html).toContain('<link rel="apple-touch-icon" href="/apple-touch-icon.png" />');
    expect(html).toContain('<link rel="manifest" href="/manifest.webmanifest" />');
    expect(meta("apple-mobile-web-app-title")).toBe("LR Dashboard");
    expect(meta("application-name")).toBe("LR Dashboard");
    expect(meta("apple-mobile-web-app-capable")).toBe("yes");
    expect(meta("mobile-web-app-capable")).toBe("yes");
    // Each once, whatever way the tag is closed (C7 nit on #1295).
    for (const name of ["apple-mobile-web-app-capable", "mobile-web-app-capable"])
      expect(html.match(new RegExp(`name="${name}"`, "g"))).toHaveLength(1);
    expect(meta("theme-color")).toBe("#f5f4f0");
  });

  it("the manifest: the names, standalone, the design colours and the icons", () => {
    const m = JSON.parse(file("public/manifest.webmanifest")) as {
      name: string;
      short_name: string;
      display: string;
      start_url: string;
      background_color: string;
      theme_color: string;
      icons: { src: string; sizes: string; type: string }[];
    };
    expect(m).toMatchObject({
      name: "Levyrail Dashboard",
      short_name: "LR Dashboard",
      display: "standalone",
      start_url: "/",
      background_color: "#f5f4f0",
      theme_color: "#f5f4f0",
    });
    for (const icon of m.icons) {
      const [w, h] = icon.sizes.split("x").map(Number);
      const p = png(icon.src.replace(/^\//, ""));
      expect([p.width, p.height]).toEqual([w, h]);
    }
    expect(m.icons.map((i) => i.sizes)).toEqual(expect.arrayContaining(["192x192", "512x512"]));
  });

  it("every icon is a solid PNG of its size (no transparency)", () => {
    expect(png("apple-touch-icon.png")).toEqual({ width: 180, height: 180, colourType: 2 });
    expect(png("icon-192.png")).toEqual({ width: 192, height: 192, colourType: 2 });
    expect(png("icon-512.png")).toEqual({ width: 512, height: 512, colourType: 2 });
  });

  it("installed on an iPhone, the page keeps clear of the notch and the home bar", () => {
    expect(html).toMatch(/name="viewport" content="[^"]*viewport-fit=cover/);
    const css = file("src/styles.css");
    for (const side of ["top", "right", "bottom", "left"])
      expect(css).toContain(`env(safe-area-inset-${side})`);
  });
});
