// R6-12b: after Approve, the re-read of the action is refused (429) or lost (offline): is the notice kept?
const { chromium } = require("playwright");
const { BASE, stubTurnstile } = require("./lib.cjs");
const ids = require("fs").readFileSync("r6/pend.txt", "utf8").split("\n");
(async () => {
  const b = await chromium.launch();
  for (const [mode, id] of [
    ["429", ids[1]],
    ["offline", ids[2]],
  ]) {
    const c = await b.newContext({
      storageState: "r6/state-a.json",
      viewport: { width: 1280, height: 900 },
    });
    await stubTurnstile(c);
    await c.addInitScript(() => sessionStorage.setItem("lr-splash", "1"));
    let decided = false;
    await c.route(/\/v1\//, async (r) => {
      const u = r.request().url();
      if (r.request().method() === "POST" && /decision$/.test(u)) {
        const resp = await r.fetch();
        decided = true;
        return r.fulfill({ response: resp });
      }
      if (decided && r.request().method() === "GET") {
        if (mode === "429")
          return r.fulfill({
            status: 429,
            headers: { "content-type": "application/problem+json", "retry-after": "30" },
            body: JSON.stringify({
              type: "x",
              title: "Too many requests",
              status: 429,
              code: "rate_limited",
            }),
          });
        return r.abort("internetdisconnected");
      }
      return r.continue();
    });
    const p = await c.newPage();
    await p.goto(BASE + "/actions/" + id, { waitUntil: "networkidle" });
    await p.waitForTimeout(500);
    await p.getByRole("button", { name: "Approve this version" }).click();
    await p.waitForTimeout(2000);
    const main = (await p.locator("main").innerText()).replace(/\s+/g, " ");
    console.log(
      mode,
      "| h1:",
      await p.locator("main h1").count(),
      "| status/alert:",
      JSON.stringify(await p.locator('main [role="status"], main [role="alert"]').allInnerTexts()),
      "| Approve still shown:",
      await p.getByRole("button", { name: "Approve this version" }).count(),
    );
    console.log("   ", main.slice(0, 220));
    await p.screenshot({ path: `r6/fix12b-${mode}.png` });
    await c.close();
  }
  await b.close();
})();
