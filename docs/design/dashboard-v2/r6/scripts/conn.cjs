const { chromium } = require("playwright");
const { BASE, stubTurnstile } = require("./lib.cjs");
const AXE = "/root/.npm/_npx/8003d8991b0d346b/node_modules/axe-core/axe.min.js";
(async () => {
  const b = await chromium.launch();
  for (const w of [390, 1280]) {
    const c = await b.newContext({
      storageState: "r6/state-a.json",
      viewport: { width: w, height: 844 },
      isMobile: w < 500,
      hasTouch: w < 500,
      deviceScaleFactor: 2,
    });
    await stubTurnstile(c);
    await c.addInitScript(() => sessionStorage.setItem("lr-splash", "1"));
    const p = await c.newPage();
    const net = [];
    p.on("response", (r) => {
      if (/\/v1\//.test(r.url())) net.push(r.status() + " " + new URL(r.url()).pathname);
    });
    await p.goto(BASE + "/connections", { waitUntil: "networkidle" });
    await p.waitForTimeout(900);
    await p.addScriptTag({ path: AXE });
    const v = await p.evaluate(async () =>
      (
        await axe.run(document.querySelector("main"), {
          runOnly: ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"],
        })
      ).violations.map((v) => v.id + " x" + v.nodes.length + " " + v.nodes[0].html.slice(0, 80)),
    );
    console.log(
      w,
      "axe:",
      v.length ? v.join(" | ") : "clean",
      "| ov",
      await p.evaluate(() => document.documentElement.scrollWidth - innerWidth),
      "| net:",
      [...new Set(net)].join(", "),
    );
    if (w === 390)
      console.log((await p.locator("main").innerText()).replace(/\s+/g, " ").slice(0, 1500));
    await p.screenshot({ path: `r6/conn-${w}.png`, fullPage: true });
    await c.close();
  }
  await b.close();
})();
