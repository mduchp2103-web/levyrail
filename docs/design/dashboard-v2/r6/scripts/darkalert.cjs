const { chromium } = require("playwright");
const { BASE, stubTurnstile } = require("./lib.cjs");
(async () => {
  const b = await chromium.launch();
  const c = await b.newContext({
    storageState: "r6/state-a.json",
    viewport: { width: 1280, height: 800 },
    colorScheme: "dark",
  });
  await stubTurnstile(c);
  await c.addInitScript(() => sessionStorage.setItem("lr-splash", "1"));
  const p = await c.newPage();
  for (const [path, fail] of [
    ["/rv/nope", null],
    ["/actions/01a2b9f0-0000-7000-8000-000000000000", null],
    ["/overview", /verified-rate|\/v1\/actions\?/],
  ]) {
    await c.unrouteAll();
    if (fail) await c.route(fail, (r) => r.abort());
    await p.goto(BASE + path, { waitUntil: "networkidle" });
    await p.waitForTimeout(800);
    const a = await p.evaluate(() =>
      [...document.querySelectorAll('[role="alert"]')]
        .filter((e) => e.offsetParent)
        .map((e) => {
          const s = getComputedStyle(e);
          return e.innerText.slice(0, 60) + " | fg " + s.color + " bg " + s.backgroundColor;
        }),
    );
    console.log(path, JSON.stringify(a));
    await p.screenshot({ path: "r6/dark-alert" + path.replace(/\//g, "_").slice(0, 20) + ".png" });
  }
  await b.close();
})();
