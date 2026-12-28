const { chromium } = require("playwright");
const { BASE, stubTurnstile } = require("./lib.cjs");
(async () => {
  const b = await chromium.launch();
  const c = await b.newContext({
    storageState: "r6/state-a.json",
    viewport: { width: +(process.argv[3] || 1280), height: 900 },
  });
  await stubTurnstile(c);
  const p = await c.newPage();
  await p.addInitScript(() => sessionStorage.setItem("lr-splash", "1"));
  const l = [];
  p.on("request", (r) => {
    if (/\/v1\//.test(r.url())) l.push(r.method() + " " + r.url().replace(BASE, ""));
  });
  await p.goto(BASE + process.argv[2], { waitUntil: "networkidle" });
  await p.waitForTimeout(1500);
  const cnt = {};
  for (const x of l) cnt[x] = (cnt[x] || 0) + 1;
  console.log(l.length, JSON.stringify(cnt, null, 1));
  await b.close();
})();
