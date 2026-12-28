// A person clicking through the menu at a human pace: requests per page, and the first 429.
const { chromium } = require("playwright");
const { BASE, stubTurnstile } = require("./lib.cjs");
const gap = +(process.argv[2] || 4000);
(async () => {
  const b = await chromium.launch();
  const c = await b.newContext({
    storageState: "r6/state-a.json",
    viewport: { width: 1280, height: 900 },
  });
  await stubTurnstile(c);
  const p = await c.newPage();
  await p.addInitScript(() => sessionStorage.setItem("lr-splash", "1"));
  let n = 0,
    t0 = Date.now(),
    first429 = null;
  const per = {};
  p.on("request", (r) => {
    if (/\/v1\//.test(r.url())) {
      n++;
    }
  });
  p.on("response", (r) => {
    if (r.status() === 429 && !first429)
      first429 = { s: ((Date.now() - t0) / 1000).toFixed(1), n, url: r.url().replace(BASE, "") };
  });
  await p.goto(BASE + "/overview", { waitUntil: "networkidle" });
  per["/overview (cold)"] = n;
  const links = [
    "Approvals",
    "Policies",
    "Connections",
    "Budgets",
    "Wallets",
    "Reports",
    "API keys",
    "Approval channels",
    "General",
    "Overview",
    "Approvals",
    "Overview",
  ];
  for (const l of links) {
    const before = n;
    await p
      .getByRole("navigation", { name: "Sections" })
      .getByRole("link", { name: l, exact: true })
      .click();
    await p.waitForLoadState("networkidle");
    await p.waitForTimeout(gap);
    per[l + " @" + ((Date.now() - t0) / 1000).toFixed(0) + "s"] = n - before;
  }
  const ui = (
    await p
      .locator("main")
      .innerText()
      .catch(() => "")
  ).slice(0, 200);
  console.log(
    JSON.stringify(per),
    "\ntotal",
    n,
    "in",
    ((Date.now() - t0) / 1000).toFixed(0) + "s",
    "\nfirst 429:",
    JSON.stringify(first429),
    "\nscreen now:",
    ui.replace(/\n/g, " | "),
  );
  await p.screenshot({ path: "r6/rate.png" });
  await b.close();
})();
