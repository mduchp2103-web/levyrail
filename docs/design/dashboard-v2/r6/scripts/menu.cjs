const { chromium } = require("playwright");
const { BASE, stubTurnstile } = require("./lib.cjs");
(async () => {
  const b = await chromium.launch();
  const c = await b.newContext({
    storageState: "r6/state-a.json",
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  await stubTurnstile(c);
  await c.addInitScript(() => sessionStorage.setItem("lr-splash", "1"));
  const p = await c.newPage();
  await p.goto(BASE + "/overview", { waitUntil: "networkidle" });
  await p.waitForTimeout(500);
  await p
    .getByRole("navigation", { name: "Quick links" })
    .getByRole("button", { name: "Menu" })
    .focus();
  await p.keyboard.press("Enter");
  await p.waitForTimeout(500);
  const info = await p.evaluate(() => {
    const e = document.activeElement;
    const box = e.closest("nav,aside,[class*=sheet],[class*=drawer],[class*=menu]");
    return {
      cls: box && box.className,
      role: box && box.getAttribute("role"),
      expanded: document.querySelector("button[aria-expanded]")?.getAttribute("aria-expanded"),
      inertMain: document.querySelector("main")?.inert,
      mainHidden: document.querySelector("main")?.getAttribute("aria-hidden"),
    };
  });
  console.log(JSON.stringify(info));
  await p.screenshot({ path: "r6/menu-open.png" });
  const stops = [];
  for (let i = 0; i < 25; i++) {
    await p.keyboard.press("Tab");
    stops.push(
      await p.evaluate(() => {
        const e = document.activeElement;
        const r = e.getBoundingClientRect();
        const t = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return (
          (e.innerText || e.getAttribute("aria-label") || "").trim().slice(0, 20) +
          (t && (t === e || e.contains(t) || t.contains(e)) ? "" : " [UNDER SHEET/OFFSCREEN]")
        );
      }),
    );
  }
  console.log(stops.join(" ; "));
  await b.close();
})();
