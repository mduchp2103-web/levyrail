// Offline: a page change, a decision with no answer, a decision whose answer is lost, and coming back.
const { chromium } = require("playwright");
const { BASE, stubTurnstile } = require("./lib.cjs");
const [id1, id2] = process.argv.slice(2);
(async () => {
  const b = await chromium.launch();
  const c = await b.newContext({
    storageState: "r6/state-a.json",
    viewport: { width: 1280, height: 900 },
  });
  await stubTurnstile(c);
  await c.addInitScript(() => sessionStorage.setItem("lr-splash", "1"));
  const p = await c.newPage();
  const posts = [];
  c.on("request", (r) => {
    if (r.method() === "POST") posts.push(new URL(r.url()).pathname);
  });
  const main = async () =>
    (
      await p
        .locator("main")
        .innerText()
        .catch(() => p.locator("body").innerText())
    )
      .replace(/\s+/g, " ")
      .slice(0, 220);
  // 1. Offline page change
  await p.goto(BASE + "/overview", { waitUntil: "networkidle" });
  await c.setOffline(true);
  await p
    .getByRole("navigation", { name: "Sections" })
    .getByRole("link", { name: "Budgets", exact: true })
    .click();
  await p.waitForTimeout(2500);
  console.log("1 offline Budgets:", await main());
  await p.screenshot({ path: "r6/off-1.png" });
  await c.setOffline(false);
  await p.waitForTimeout(3000);
  console.log("1 back online (no click):", await main());
  // 2. Approve with no network at all
  await p.goto(BASE + "/actions/" + id1, { waitUntil: "networkidle" });
  await p.waitForTimeout(400);
  await c.setOffline(true);
  await p.getByRole("button", { name: "Approve this version" }).click();
  await p.waitForTimeout(3000);
  console.log("2 approve offline:", await main());
  await p.screenshot({ path: "r6/off-2.png" });
  await c.setOffline(false);
  await p.waitForTimeout(3000);
  console.log("2 online again:", await main());
  // 3. The decision reaches the API, its answer is lost
  await p.goto(BASE + "/actions/" + id2, { waitUntil: "networkidle" });
  await p.waitForTimeout(400);
  await p.route("**/v1/approvals/*/decision", async (r) => {
    const res = await r.fetch();
    console.log("   (API answered", res.status() + "; the browser never sees it)");
    await r.abort("connectionreset");
  });
  await p.getByRole("button", { name: "Approve this version" }).click();
  await p.waitForTimeout(3000);
  console.log("3 answer lost:", await main());
  await p.screenshot({ path: "r6/off-3.png" });
  console.log("POSTs:", JSON.stringify(posts));
  await b.close();
})();
