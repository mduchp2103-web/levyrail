const { chromium } = require("playwright");
const { execSync } = require("child_process");
const fs = require("fs");
const { BASE, stubTurnstile } = require("./lib.cjs");
const sql = (q) =>
  execSync(`psql -h 127.0.0.1 -U postgres -d levyrail_r6 -At -c "${q}"`).toString().trim();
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
  const net = [];
  p.on("response", (r) => {
    if (r.status() === 401) net.push(r.request().method() + " " + new URL(r.url()).pathname);
  });
  for (const [how, path] of [
    ["focus", "/budgets"],
    ["click", "/connections"],
  ]) {
    await p.goto(BASE + path, { waitUntil: "networkidle" });
    await p.waitForTimeout(600);
    console.log(how, "signed in:", !(await p.getByLabel("E-mail").count()));
    sql(
      "update sessions set revoked_at=now() where user_id='5ba5f341-6f01-42f1-9376-d24fe4f0a89c' and revoked_at is null",
    );
    if (how === "focus") await p.evaluate(() => window.dispatchEvent(new Event("focus")));
    else await p.locator("nav a", { hasText: "Budgets" }).first().click();
    await p.waitForTimeout(1500);
    console.log(
      "  ",
      (await p.locator("body").innerText()).replace(/\s+/g, " ").slice(0, 200),
      "| 401s:",
      net.splice(0).join(", "),
    );
    if (how === "focus") {
      await b.close();
      return;
    }
  }
  await b.close();
})();
