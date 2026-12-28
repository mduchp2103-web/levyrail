// Reflow and zoom: page overflow, offenders outside the viewport, and how much the fixed bars cover.
const { chromium } = require("playwright");
const { BASE, stubTurnstile } = require("./lib.cjs");
const id = require("fs").readFileSync("r6/first-id.txt", "utf8").trim();
const pages = (
  process.argv[2] ||
  "/overview,/approvals,/actions/ID,/policies,/budgets,/settings/api-keys,/reports,/connections,/install,/start"
).split(",");
const sizes = (process.argv[3] || "640x360,320x256,320x568,360x640")
  .split(",")
  .map((s) => s.split("x").map(Number));
const textZoom = process.argv[4] === "text";
(async () => {
  const b = await chromium.launch();
  for (const [w, h] of sizes) {
    const c = await b.newContext({
      storageState: "r6/state-a.json",
      viewport: { width: w, height: h },
      isMobile: w <= 400 && h > 500,
      hasTouch: w <= 400 && h > 500,
    });
    await stubTurnstile(c);
    const p = await c.newPage();
    await p.addInitScript(() => sessionStorage.setItem("lr-splash", "1"));
    for (const path0 of pages) {
      const path = path0.replace("ID", id);
      await p.goto(BASE + path, { waitUntil: "networkidle" });
      await p.waitForTimeout(600);
      if (textZoom) {
        await p.addStyleTag({ content: "html{font-size:200% !important}" });
        await p.waitForTimeout(300);
      }
      const r = await p.evaluate(() => {
        const W = document.documentElement.clientWidth,
          H = innerHeight;
        const scrollW = document.documentElement.scrollWidth;
        const inScroller = (e) => {
          for (let a = e.parentElement; a && a !== document.body; a = a.parentElement) {
            const o = getComputedStyle(a).overflowX;
            if (o === "auto" || o === "scroll" || o === "hidden" || o === "clip") return true;
          }
          return false;
        };
        const off = [];
        for (const e of document.querySelectorAll("body *")) {
          const r = e.getBoundingClientRect();
          if (
            r.width &&
            r.right > W + 1 &&
            !inScroller(e) &&
            getComputedStyle(e).position !== "fixed"
          )
            off.push(
              (e.className && e.className.baseVal === undefined ? e.className : e.tagName)
                .toString()
                .split(" ")[0] +
                "@" +
                Math.round(r.right),
            );
        }
        const bars = [...document.querySelectorAll("body *")]
          .filter((e) => {
            const s = getComputedStyle(e).position;
            return (s === "fixed" || s === "sticky") && e.getBoundingClientRect().height > 0;
          })
          .map((e) => {
            const r = e.getBoundingClientRect();
            return {
              c: (e.className || e.tagName).toString().split(" ")[0],
              top: Math.round(r.top),
              h: Math.round(r.height),
              w: Math.round(r.width),
            };
          })
          .filter((x) => x.w > W * 0.5 && x.top < H && x.top + x.h > 0);
        const covered = bars.reduce(
          (s, x) => s + Math.max(0, Math.min(H, x.top + x.h) - Math.max(0, x.top)),
          0,
        );
        const clipped = [...document.querySelectorAll("button,a,label,th,td,h1,h2,h3,p,span,dt,dd")]
          .filter((e) => {
            const cs = getComputedStyle(e);
            return (
              e.scrollWidth > e.clientWidth + 2 &&
              (cs.overflow === "hidden" || cs.overflowX === "hidden") &&
              cs.textOverflow !== "ellipsis" &&
              e.clientWidth > 0
            );
          })
          .slice(0, 5)
          .map((e) => e.tagName + ":" + e.innerText.slice(0, 25));
        return {
          scrollW,
          W,
          off: [...new Set(off)].slice(0, 6),
          bars,
          covered: Math.round((100 * covered) / H),
          clipped,
        };
      });
      console.log(
        `${w}x${h}${textZoom ? " text200%" : ""} ${path0}: ${r.scrollW > r.W ? "H-SCROLL " + r.scrollW + ">" + r.W : "ok"}; bars cover ${r.covered}% ${JSON.stringify(r.bars.map((x) => x.c + ":" + x.h))}${r.off.length ? " off=" + r.off.join(",") : ""}${r.clipped.length ? " clipped=" + r.clipped.join("|") : ""}`,
      );
      await p.screenshot({
        path: `r6/rf-${w}x${h}${textZoom ? "t" : ""}-${path0.replace(/\W+/g, "_")}.png`,
      });
    }
    await c.close();
  }
  await b.close();
})();
