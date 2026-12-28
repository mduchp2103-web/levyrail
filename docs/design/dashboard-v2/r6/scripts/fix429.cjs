const { chromium } = require("playwright");
const { BASE, stubTurnstile } = require("./lib.cjs");
const P = (path) =>
  JSON.stringify({
    type: "https://levyrail.com/problems/rate_limited",
    title: "Too many requests",
    status: 429,
    code: "rate_limited",
    retryable: true,
    instance: path,
  });
(async () => {
  const b = await chromium.launch();
  for (const [name, re, path, scheme, w] of [
    ["overview", /\/v1\/actions\?/, "/overview", "dark", 1280],
    ["shell", /\/v1\/session$/, "/overview", "dark", 390],
    [
      "action",
      /\/v1\/actions\/[^/?]+$/,
      "/actions/" + require("fs").readFileSync("r6/pend.txt", "utf8").split("\n")[3],
      "light",
      1280,
    ],
  ]) {
    const c = await b.newContext({
      storageState: "r6/state-a.json",
      viewport: { width: w, height: 800 },
      colorScheme: scheme,
      deviceScaleFactor: 2,
    });
    await stubTurnstile(c);
    await c.addInitScript(() => sessionStorage.setItem("lr-splash", "1"));
    await c.route(re, (r) =>
      r.fulfill({
        status: 429,
        headers: { "content-type": "application/problem+json", "retry-after": "33" },
        body: P(path),
      }),
    );
    const p = await c.newPage();
    await p.goto(BASE + path, { waitUntil: "networkidle" });
    await p.waitForTimeout(800);
    const alerts = await p.locator('[role="alert"]').allInnerTexts();
    console.log(name, JSON.stringify(alerts.map((a) => a.replace(/\s+/g, " "))));
    await p.screenshot({ path: `r6/fix429-${name}.png` });
    await c.close();
  }
  await b.close();
})();
