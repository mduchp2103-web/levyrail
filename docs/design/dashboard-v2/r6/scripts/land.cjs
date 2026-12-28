// Landing: axe, keyboard stops without a mark, 320 reflow and 200% text, on every page.
const { chromium } = require("playwright");
const fs = require("fs");
const AXE = "/root/.npm/_npx/8003d8991b0d346b/node_modules/axe-core/axe.min.js";
const dir = process.argv[2];
const pages = fs.readdirSync(dir).filter((f) => f.endsWith(".html"));
(async () => {
  const b = await chromium.launch();
  const agg = {};
  const c = await b.newContext({ viewport: { width: 1280, height: 900 } });
  await c.route(/challenges\.cloudflare\.com|plausible|googletagmanager/, (r) => r.abort());
  const p = await c.newPage();
  const c2 = await b.newContext({
    viewport: { width: 320, height: 568 },
    isMobile: true,
    hasTouch: true,
  });
  await c2.route(/challenges\.cloudflare\.com/, (r) => r.abort());
  const q = await c2.newPage();
  for (const f of pages) {
    await p.goto("http://127.0.0.1:5198/" + f, { waitUntil: "load" });
    await p.waitForTimeout(300);
    await p.addScriptTag({ path: AXE });
    const v = await p.evaluate(async () =>
      (
        await axe.run(document, { runOnly: ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"] })
      ).violations.map((v) => v.id + "x" + v.nodes.length + " " + v.nodes[0].target.join(" ")),
    );
    let noring = [];
    for (let i = 0; i < 60; i++) {
      await p.keyboard.press("Tab");
      const s = await p.evaluate(() => {
        const e = document.activeElement;
        if (!e || e === document.body) return null;
        const cs = getComputedStyle(e);
        const ring =
          (cs.outlineStyle !== "none" && parseFloat(cs.outlineWidth) > 0) ||
          cs.boxShadow !== "none";
        return ring
          ? null
          : e.tagName +
              ":" +
              (e.innerText || e.getAttribute("aria-label") || "").trim().slice(0, 25);
      });
      if (s) noring.push(s);
    }
    await q.goto("http://127.0.0.1:5198/" + f, { waitUntil: "load" });
    await q.waitForTimeout(200);
    const rf = await q.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    await q.addStyleTag({ content: "html{font-size:200% !important}" });
    await q.waitForTimeout(150);
    const rf2 = await q.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    const line = `${f}: axe=${v.length ? v.join(" | ") : "clean"}; no-ring=${[...new Set(noring)].slice(0, 4).join(",") || 0}; 320 overflow=${rf}px; 320+text200% overflow=${rf2}px`;
    if (v.length || noring.length || rf > 0 || rf2 > 0) console.log(line);
    else agg.clean = (agg.clean || 0) + 1;
  }
  console.log("fully clean pages:", agg.clean || 0, "of", pages.length);
  await b.close();
})();
