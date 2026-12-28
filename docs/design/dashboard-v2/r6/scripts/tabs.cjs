// Two tabs of one person on one action: decide in A, then in the stale B.
const { chromium } = require("playwright");
const { BASE, stubTurnstile } = require("./lib.cjs");
const [id, mode] = process.argv.slice(2);
(async () => {
  const b = await chromium.launch();
  const c = await b.newContext({
    storageState: "r6/state-a.json",
    viewport: { width: 1280, height: 900 },
  });
  await stubTurnstile(c);
  await c.addInitScript(() => sessionStorage.setItem("lr-splash", "1"));
  const A = await c.newPage(),
    B = await c.newPage();
  const posts = [];
  c.on("request", (r) => {
    if (r.method() !== "GET" && /\/v1\//.test(r.url()))
      posts.push(r.method() + " " + new URL(r.url()).pathname);
  });
  c.on("response", (r) => {
    if (r.request().method() !== "GET" && /\/v1\//.test(r.url())) posts.push("  -> " + r.status());
  });
  for (const p of [A, B]) {
    await p.goto(BASE + "/actions/" + id, { waitUntil: "networkidle" });
    await p.waitForTimeout(500);
  }
  const say = async (p, l) =>
    console.log(
      l.padEnd(26),
      (await p.locator("main").innerText())
        .replace(/\s+/g, " ")
        .match(
          /(Approved\.|Rejected\.|Cancelled\.|Your decision[^.]*\.|This action changed[^.]*\.|Could not[^.]*\.|Sign in[^.]*|signed out[^.]*|Authorization[^A-Z]*\w+)/gi,
        )
        ?.slice(0, 3)
        .join(" ‖ "),
    );
  if (mode === "decide") {
    await A.getByRole("button", { name: "Approve this version" }).click();
    await A.waitForTimeout(1500);
    await say(A, "A after approve");
    await B.bringToFront();
    await B.waitForTimeout(800);
    await say(B, "B on focus (no reload)");
    console.log(
      "B still offers Approve:",
      await B.getByRole("button", { name: "Approve this version" }).count(),
    );
    if (await B.getByRole("button", { name: "Reject" }).count()) {
      await B.getByRole("button", { name: "Reject" }).click();
      await B.waitForTimeout(300);
      const cf = B.getByRole("button", { name: "Confirm: reject" });
      if (await cf.count()) await cf.click();
      await B.waitForTimeout(1500);
      await say(B, "B after stale reject");
      await B.screenshot({ path: "r6/tabs-B.png" });
    }
  }
  if (mode === "signout") {
    await A.getByRole("button", { name: "Sign out" }).click();
    await A.waitForTimeout(1500);
    await say(A, "A after sign out");
    await B.bringToFront();
    await B.waitForTimeout(800);
    await say(B, "B on focus");
    await B.getByRole("button", { name: "Approve this version" }).click();
    await B.waitForTimeout(1500);
    await say(B, "B after approve");
    await B.screenshot({ path: "r6/tabs-signout-B.png" });
    await A.goBack();
    await A.waitForTimeout(1000);
    await say(A, "A after Back");
    await A.screenshot({ path: "r6/tabs-signout-A-back.png" });
  }
  console.log(posts.join("\n"));
  await b.close();
})();
