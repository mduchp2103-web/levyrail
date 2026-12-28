// R6-12a: Overview requests cold, after a 6 s trip to an action and back, and the approve pace that hit 429.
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
  let l = [];
  p.on("request", (r) => {
    if (/\/v1\//.test(r.url())) l.push(r.method() + " " + new URL(r.url()).pathname);
  });
  await p.goto(BASE + "/overview", { waitUntil: "networkidle" });
  await p.waitForTimeout(1000);
  console.log("cold:", l.length);
  l = [];
  await p.locator("main a[href^='/actions/']").first().click();
  await p.waitForLoadState("networkidle");
  await p.waitForTimeout(1000);
  console.log("action page:", l.length);
  l = [];
  await p.waitForTimeout(4000);
  await p.goBack();
  await p.waitForLoadState("networkidle");
  await p.waitForTimeout(1000);
  const cnt = {};
  for (const x of l) cnt[x] = (cnt[x] || 0) + 1;
  console.log("return after ~6 s:", l.length, JSON.stringify(cnt));
  await b.close();
})();
