// R6-12f: tab through an action page; count focus stops drawn under the fixed decision bar or tab bar.
const { chromium } = require("playwright");
const { BASE, stubTurnstile } = require("./lib.cjs");
const id = require("fs").readFileSync("r6/pend.txt", "utf8").split("\n")[3];
(async () => {
  const b = await chromium.launch();
  for (const [w, h] of [
    [390, 844],
    [1280, 800],
    [640, 360],
  ]) {
    const c = await b.newContext({
      storageState: "r6/state-a.json",
      viewport: { width: w, height: h },
      isMobile: w < 500,
      hasTouch: w < 500,
    });
    await stubTurnstile(c);
    await c.addInitScript(() => sessionStorage.setItem("lr-splash", "1"));
    const p = await c.newPage();
    await p.goto(BASE + "/actions/" + id, { waitUntil: "networkidle" });
    await p.waitForTimeout(600);
    await p.locator("main h1").click();
    let under = [],
      n = 0;
    for (let i = 0; i < 40; i++) {
      await p.keyboard.press("Tab");
      await p.waitForTimeout(60);
      const r = await p.evaluate(() => {
        const a = document.activeElement;
        if (!a || !a.closest("main")) return null;
        if (a.closest(".decision-bar")) return "bar";
        const q = a.getBoundingClientRect();
        const covers = [
          ...document.querySelectorAll(".decision-bar, .lr-tabbar, nav[aria-label*='Main'] "),
        ]
          .filter(
            (e) =>
              getComputedStyle(e).position === "fixed" || getComputedStyle(e).position === "sticky",
          )
          .map((e) => e.getBoundingClientRect());
        const hit = covers.some(
          (k) =>
            q.bottom > k.top + 1 && q.top < k.bottom - 1 && q.right > k.left && q.left < k.right,
        );
        return (
          (hit ? "UNDER " : "ok ") +
          (a.innerText || a.getAttribute("aria-label") || a.tagName).trim().slice(0, 25)
        );
      });
      if (r === null || r === "bar") continue;
      n++;
      if (r.startsWith("UNDER")) under.push(r);
    }
    console.log(
      `${w}x${h}: ${under.length} of ${n} main stops under a fixed bar`,
      under.slice(0, 4).join(" | "),
    );
    await c.close();
  }
  await b.close();
})();
