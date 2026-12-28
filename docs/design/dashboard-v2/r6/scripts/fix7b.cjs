// R7-12b: the session ends under an open action page; press Approve; read the card; sign in again
// on this tab (the e-mailed code if offered, else the link) and see where it lands.
const { chromium } = require("playwright");
const { execSync } = require("child_process");
const fs = require("fs");
const { BASE, stubTurnstile } = require("./lib.cjs");
const sql = (q) =>
  execSync(`psql -h 127.0.0.1 -U postgres -d levyrail_r6 -At -c "${q}"`).toString().trim();
const id = fs.readFileSync("r6/pend.txt", "utf8").split("\n")[3];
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
  await p.goto(BASE + "/actions/" + id, { waitUntil: "networkidle" });
  await p.waitForTimeout(600);
  sql(
    "update sessions set revoked_at=now() where user_id='5ba5f341-6f01-42f1-9376-d24fe4f0a89c' and revoked_at is null",
  );
  sql("delete from magic_link_tokens");
  await p.getByRole("button", { name: "Approve this version" }).click();
  await p.waitForTimeout(1500);
  console.log("card:", (await p.locator("body").innerText()).replace(/\s+/g, " ").slice(0, 260));
  await p.screenshot({ path: "r6/fix7b-card.png" });
  const logStart = fs.statSync("r6/api.log").size;
  await p.getByLabel("E-mail").fill("owner-a@example.test");
  await p.getByRole("button", { name: /Send sign-in link/ }).click();
  await p.waitForTimeout(2500);
  console.log(
    "after send:",
    (await p.locator("main, body").first().innerText()).replace(/\s+/g, " ").slice(0, 220),
  );
  const mail = fs.readFileSync("r6/api.log", "utf8").slice(logStart);
  const code = (mail.match(/\b(\d{6}|[A-Z0-9]{4}-[A-Z0-9]{4})\b/) || [])[1];
  const link = (mail.match(/http:\/\/127\.0\.0\.1:5199\/auth\/callback#token=[\w-]+/) || [])[0];
  console.log("mail has code:", code || "no", "| link:", link ? "yes" : "no");
  const codeBox = p.getByLabel(/code/i);
  if (code && (await codeBox.count())) {
    await codeBox.first().fill(code);
    await p.keyboard.press("Enter");
    await p.waitForTimeout(2500);
    console.log("code route ->", new URL(p.url()).pathname);
  } else if (link) {
    await p.goto(link);
    await p.waitForTimeout(2500);
    console.log("link route ->", new URL(p.url()).pathname);
  }
  await c.storageState({ path: "r6/state-a.json" });
  await b.close();
})();
