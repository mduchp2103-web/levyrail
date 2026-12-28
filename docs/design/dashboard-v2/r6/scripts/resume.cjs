const { chromium } = require("playwright");
const { BASE, stubTurnstile } = require("./lib.cjs");
(async () => {
  const b = await chromium.launch();
  const c = await b.newContext({
    storageState: "r6/state-a.json",
    viewport: { width: 1280, height: 900 },
  });
  await stubTurnstile(c);
  await c.addInitScript(() => sessionStorage.setItem("lr-splash", "1"));
  const p = await c.newPage();
  await p.goto(BASE + "/overview", { waitUntil: "networkidle" });
  await p.locator("button", { hasText: "Resume agents" }).first().click();
  await p.waitForTimeout(500);
  const d = p.getByRole("dialog");
  console.log((await d.innerText()).replace(/\s+/g, " ").slice(0, 300));
  const inp = d.locator("input");
  if (await inp.count()) await inp.fill("round 7 done");
  await d
    .getByRole("button", { name: /Resume/ })
    .last()
    .click();
  await p.waitForTimeout(1500);
  console.log((await p.locator("header").innerText()).replace(/\s+/g, " ").slice(-60));
  await b.close();
})();
