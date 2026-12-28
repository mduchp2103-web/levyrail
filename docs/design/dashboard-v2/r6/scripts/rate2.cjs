// Approving from the Overview: open the first waiting row, approve, go back; human pace.
const { chromium } = require("playwright");
const { BASE, stubTurnstile } = require("./lib.cjs");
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
    t0 = Date.now();
  const log = [];
  p.on("request", (r) => {
    if (/\/v1\//.test(r.url())) n++;
  });
  p.on("response", (r) => {
    if (r.status() === 429)
      log.push(
        `429 @${((Date.now() - t0) / 1000).toFixed(1)}s req#${n} ${r.request().method()} ${new URL(r.url()).pathname} retry-after=${r.headers()["retry-after"]}`,
      );
  });
  await p.goto(BASE + "/overview", { waitUntil: "networkidle" });
  for (let i = 0; i < 5; i++) {
    const row = p
      .locator("section", { hasText: "Waiting for approval" })
      .getByRole("link")
      .filter({ hasText: "custom." })
      .first();
    if (!(await row.count())) {
      log.push(
        "no row at step " +
          i +
          ": " +
          (await p.locator("main").innerText()).slice(0, 160).replace(/\n/g, " | "),
      );
      break;
    }
    await row.click();
    await p.waitForLoadState("networkidle");
    await p.waitForTimeout(2500);
    const btn = p.getByRole("button", { name: "Approve this version" });
    if (!(await btn.count())) {
      log.push(
        "no Approve at step " +
          i +
          ": " +
          (await p.locator("main").innerText()).slice(0, 200).replace(/\n/g, " | "),
      );
      await p.screenshot({ path: "r6/rate2-" + i + ".png" });
      await p.goBack();
      continue;
    }
    await btn.click();
    await p.waitForTimeout(2000);
    await p.screenshot({ path: "r6/rate2-after-" + i + ".png" });
    log.push(
      `step ${i} @${((Date.now() - t0) / 1000).toFixed(0)}s req=${n}: ${(await p.locator("main").innerText()).match(/Approved\.|Could not[^\n]*|Too many[^\n]*|wait[^\n]*/i)?.[0]}`,
    );
    await p.goBack();
    await p.waitForLoadState("networkidle");
    await p.waitForTimeout(1500);
    log.push(
      `  back on Overview req=${n}: ${(await p.locator("main").innerText()).slice(0, 120).replace(/\n/g, " | ")}`,
    );
  }
  console.log(log.join("\n"));
  await p.screenshot({ path: "r6/rate2-end.png" });
  await b.close();
})();
