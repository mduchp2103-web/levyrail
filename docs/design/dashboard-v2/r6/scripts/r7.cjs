// Round 7: rights change while an approval page is open. The change is made in the database
// (or in another tab); then the open page's Approve is pressed.
const { chromium } = require("playwright");
const { execSync } = require("child_process");
const { BASE, stubTurnstile } = require("./lib.cjs");
const sql = (q) =>
  execSync(`psql -h 127.0.0.1 -U postgres -d levyrail_r6 -At -c "${q.replace(/"/g, '\\"')}"`)
    .toString()
    .trim();
// The local org and user of owner-a, from `select u.id, u.org_id from users u`; set by the caller.
const ORG = process.env.R7_ORG,
  USER = process.env.R7_USER;
const [mode, id] = process.argv.slice(2);
(async () => {
  const b = await chromium.launch();
  const c = await b.newContext({
    storageState: "r6/state-a.json",
    viewport: { width: 1280, height: 900 },
  });
  await stubTurnstile(c);
  await c.addInitScript(() => sessionStorage.setItem("lr-splash", "1"));
  const net = [];
  c.on("response", (r) => {
    if (/\/v1\//.test(r.url()) && (r.request().method() !== "GET" || r.status() >= 400))
      net.push(`${r.request().method()} ${new URL(r.url()).pathname} -> ${r.status()}`);
  });
  const p = await c.newPage();
  await p.goto(BASE + "/actions/" + id, { waitUntil: "networkidle" });
  await p.waitForTimeout(600);
  const txt = async () => (await p.locator("body").innerText()).replace(/\s+/g, " ");
  const pick = (t) =>
    (
      t.match(
        /(Approved\.|Rejected\.|Your decision[^.]*\.[^.]*\.?|This action changed[^.]*\.|Could not[^.]*\.|Sign in to Levyrail|account[^.]*locked[^.]*\.|paused[^.]*\.|Paused[^.]*\.|refused \([a-z_]+\)[^.]*\.|You (?:can|may)[^.]*\.)/gi,
      ) || []
    )
      .slice(0, 4)
      .join(" ‖ ");
  if (mode === "role")
    console.log("db:", sql(`update users set role='viewer' where id='${USER}' returning role`));
  if (mode === "session")
    console.log(
      "db:",
      sql(
        `update sessions set revoked_at=now() where user_id='${USER}' and revoked_at is null returning id`,
      ).split("\n").length,
      "session(s) revoked",
    );
  if (mode === "lock")
    console.log(
      "db:",
      sql(`select org_id from lock_account('${ORG}'::uuid, 'ops:on-call', 'round 7 local test')`),
    );
  if (mode === "pause") {
    const t2 = await c.newPage();
    await t2.goto(BASE + "/overview", { waitUntil: "networkidle" });
    await t2.locator("button", { hasText: "Pause all agents" }).first().click();
    await t2.waitForTimeout(500);
    await t2.getByRole("dialog").locator("input").fill("round 7 local test");
    const confirm = t2.getByRole("dialog").getByRole("button", { name: /Pause/ });
    console.log(
      "pause dialog buttons:",
      await t2.getByRole("dialog").getByRole("button").allInnerTexts(),
    );
    await confirm.last().click();
    await t2.waitForTimeout(1200);
    console.log(
      "tab 2:",
      pick(await t2.locator("body").innerText()) ||
        (await t2.locator("header").innerText()).replace(/\s+/g, " ").slice(-60),
    );
    await p.bringToFront();
  }
  await p.waitForTimeout(500);
  console.log(
    "page before press:",
    (await p.locator("header").innerText()).replace(/\s+/g, " ").slice(-40),
    "| Approve shown:",
    await p.getByRole("button", { name: "Approve this version" }).count(),
  );
  const ap = p.getByRole("button", { name: "Approve this version" });
  if (await ap.count()) {
    await ap.click();
    await p.waitForTimeout(2000);
  }
  console.log("after press:", pick(await txt()) || (await txt()).slice(0, 200));
  await p.screenshot({ path: `r6/r7-${mode}-press.png` });
  await p.reload({ waitUntil: "networkidle" });
  await p.waitForTimeout(800);
  console.log(
    "after reload:",
    (await txt()).slice(0, 160),
    "| Approve shown:",
    await p.getByRole("button", { name: "Approve this version" }).count(),
  );
  await p.screenshot({ path: `r6/r7-${mode}-reload.png` });
  console.log("net:", net.join(" ; "));
  if (mode === "role")
    console.log("restore:", sql(`update users set role='owner' where id='${USER}' returning role`));
  if (mode === "lock")
    console.log(
      "restore:",
      sql(`select org_id from unlock_account('${ORG}'::uuid, 'ops:on-call', 'round 7 done')`),
    );
  console.log("action now:", sql(`select authorization_status from actions where id='${id}'`));
  await b.close();
})();
