// R6-12c: does Cancel keep the action drawn while the request runs? Samples the h1 every frame.
const { chromium } = require("playwright");
const { BASE, stubTurnstile } = require("./lib.cjs");
const id = require("fs").readFileSync("r6/pend.txt", "utf8").split("\n")[2];
(async () => {
  const b = await chromium.launch();
  const c = await b.newContext({
    storageState: "r6/state-a.json",
    viewport: { width: 1280, height: 900 },
  });
  await stubTurnstile(c);
  await c.addInitScript(() => sessionStorage.setItem("lr-splash", "1"));
  await c.route(/\/cancel$/, async (r) => {
    await new Promise((x) => setTimeout(x, 1200));
    r.continue();
  });
  const p = await c.newPage();
  await p.goto(BASE + "/actions/" + id, { waitUntil: "networkidle" });
  await p.waitForTimeout(600);
  console.log(
    "buttons:",
    (await p.locator("main button").allInnerTexts())
      .map((t) => t.trim())
      .filter(Boolean)
      .join(" | "),
  );
  await p.getByRole("button", { name: "Cancel this action" }).click();
  await p.waitForTimeout(400);

  await p.evaluate(() => {
    window.__s = [];
    const t0 = performance.now();
    const tick = () => {
      const h = document.querySelector("main h1");
      const busy = document.querySelector('[aria-busy="true"]');
      window.__s.push(
        Math.round(performance.now() - t0) + ":" + (h ? "h1" : "-") + (busy ? "+busy" : ""),
      );
      if (performance.now() - t0 < 3500) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  await p.getByRole("button", { name: "Confirm: cancel" }).click();
  await p.waitForTimeout(300);
  await p.screenshot({ path: "r6/fix12c-busy.png" });
  await p.waitForTimeout(3300);
  const s = await p.evaluate(() => window.__s);
  const changes = s.filter((v, i) => i === 0 || v.split(":")[1] !== s[i - 1].split(":")[1]);
  console.log("states:", changes.join(" "));
  console.log("after:", (await p.locator("main").innerText()).replace(/\s+/g, " ").slice(0, 160));
  await p.screenshot({ path: "r6/fix12c-after.png" });
  await b.close();
})();
