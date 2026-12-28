// Signs in one person by the console magic link; saves storage state to r6/state-<name>.json.
const { chromium } = require("playwright");
const fs = require("fs");
const [email, name] = process.argv.slice(2);
(async () => {
  const b = await chromium.launch();
  const c = await b.newContext({ viewport: { width: 1280, height: 900 } });
  await require("./lib.cjs").stubTurnstile(c);
  const p = await c.newPage();
  await p.addInitScript(() => sessionStorage.setItem("lr-splash", "1"));
  await p.goto("http://127.0.0.1:5199/", { waitUntil: "networkidle" });
  const before = fs.readFileSync("r6/api.log", "utf8").length;
  await p.getByLabel("E-mail").fill(email);
  await p.getByRole("button", { name: "Send sign-in link" }).click();
  let log = "";
  for (let i = 0; i < 30 && !/auth\/callback/.test(log); i++) {
    await p.waitForTimeout(500);
    log = fs.readFileSync("r6/api.log", "utf8").slice(before);
  }
  console.log((await p.locator("body").innerText()).slice(0, 400));
  const m = log.match(/https?:\/\/[^\s"]+/g);
  console.log("links:", m);
  const link = (m || []).find((l) => l.includes("5199")) || (m || [])[0];
  if (link) {
    await p.goto(link, { waitUntil: "networkidle" });
    await p.waitForTimeout(2000);
    console.log(p.url());
    console.log((await p.locator("body").innerText()).slice(0, 800));
  }
  await c.storageState({ path: `r6/state-${name}.json` });
  await p.screenshot({ path: `r6/signin-${name}.png` });
  await b.close();
})();
