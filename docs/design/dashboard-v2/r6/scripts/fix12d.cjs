const { chromium } = require("playwright");
const { BASE, stubTurnstile } = require("./lib.cjs");
const id = require("fs").readFileSync("r6/pend.txt", "utf8").split("\n")[0];
(async () => {
  const b = await chromium.launch();
  for (const [w, h] of [
    [320, 568],
    [360, 740],
    [379, 740],
    [380, 740],
    [390, 844],
    [1280, 800],
  ]) {
    const c = await b.newContext({
      storageState: "r6/state-a.json",
      viewport: { width: w, height: h },
      isMobile: w < 500,
      hasTouch: w < 500,
      deviceScaleFactor: w === 320 ? 2 : 1,
    });
    await stubTurnstile(c);
    await c.addInitScript(() => sessionStorage.setItem("lr-splash", "1"));
    const p = await c.newPage();
    await p.goto(BASE + "/actions/" + id, { waitUntil: "networkidle" });
    await p.waitForTimeout(700);
    const r = await p.evaluate(() => {
      const g = (n) => {
        const e = [...document.querySelectorAll("button")].find((x) =>
          x.innerText.trim().startsWith(n),
        );
        if (!e) return null;
        const q = e.getBoundingClientRect();
        return `${Math.round(q.left)}..${Math.round(q.right)}x${Math.round(q.top)}..${Math.round(q.bottom)}`;
      };
      const bar = document.querySelector(".decision-buttons")?.closest("[class*=decision]");
      const bb = bar && bar.getBoundingClientRect();
      return {
        approve: g("Approve"),
        reject: g("Reject"),
        bar:
          bb &&
          `${Math.round(bb.top)}..${Math.round(bb.bottom)} (${Math.round(((bb.bottom - bb.top) / innerHeight) * 100)}% of height)`,
        overflow: document.documentElement.scrollWidth - innerWidth,
      };
    });
    console.log(w + "x" + h, JSON.stringify(r));
    if (w <= 380) await p.screenshot({ path: `r6/fix12d-${w}.png` });
    await c.close();
  }
  await b.close();
})();
