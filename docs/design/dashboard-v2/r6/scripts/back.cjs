// Back button: after sign-out, after an approval, and a filter kept across a detail visit.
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
  const txt = async () => (await p.locator("body").innerText()).replace(/\s+/g, " ").slice(0, 140);
  // 1. Filter kept?
  await p.goto(BASE + "/approvals", { waitUntil: "networkidle" });
  await p.waitForTimeout(500);
  const sel = p.locator("select").first();
  const opts = await sel.locator("option").allInnerTexts();
  console.log("filter options:", opts.join(" / "));
  await sel.selectOption({ label: "Authorized" }).catch(() => {});
  await p.waitForTimeout(800);
  console.log("url after filter:", p.url().replace(BASE, ""));
  const link = p.locator("main a").filter({ hasText: "custom." }).first();
  if (await link.count()) {
    await link.click();
    await p.waitForLoadState("networkidle");
    await p.waitForTimeout(500);
    await p.goBack();
    await p.waitForTimeout(800);
    console.log(
      "after Back: url",
      p.url().replace(BASE, ""),
      "filter =",
      await sel.evaluate((s) => s.options[s.selectedIndex].text),
    );
  }
  // 2. Sign out, then Back: is A's private page drawn again?
  await p.goto(BASE + "/approvals", { waitUntil: "networkidle" });
  await p.waitForTimeout(500);
  await p.getByRole("button", { name: "Sign out" }).click();
  await p.waitForTimeout(1200);
  console.log("after sign out:", p.url().replace(BASE, ""), "|", await txt());
  await p.goBack();
  await p.waitForTimeout(1200);
  console.log("Back #1:", p.url().replace(BASE, ""), "|", await txt());
  await p.screenshot({ path: "r6/back-1.png" });
  await p.goBack();
  await p.waitForTimeout(1200);
  console.log("Back #2:", p.url().replace(BASE, ""), "|", await txt());
  await p.screenshot({ path: "r6/back-2.png" });
  await b.close();
})();
