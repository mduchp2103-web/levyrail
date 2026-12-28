// Two tabs, another person signs in in tab 2; tab 1 (still drawing A's action) presses Approve.
const { chromium } = require("playwright");
const fs = require("fs");
const { BASE, stubTurnstile } = require("./lib.cjs");
const id = process.argv[2];
(async () => {
  const b = await chromium.launch();
  const c = await b.newContext({
    storageState: "r6/state-a.json",
    viewport: { width: 1280, height: 900 },
  });
  await stubTurnstile(c);
  await c.addInitScript(() => sessionStorage.setItem("lr-splash", "1"));
  const posts = [];
  c.on("response", (r) => {
    if (r.request().method() === "POST")
      posts.push(
        r.status() + " " + new URL(r.url()).pathname + " " + (r.headers()["content-type"] || ""),
      );
  });
  const T1 = await c.newPage();
  await T1.goto(BASE + "/actions/" + id, { waitUntil: "networkidle" });
  await T1.waitForTimeout(500);
  const T2 = await c.newPage();
  await T2.goto(BASE + "/", { waitUntil: "networkidle" });
  await T2.waitForTimeout(500);
  console.log(
    "T2 at start:",
    (await T2.locator("body").innerText()).replace(/\s+/g, " ").slice(0, 80),
  );
  // T2: sign out A, then sign in as B in the same browser.
  const so = T2.getByRole("button", { name: "Sign out" });
  if (await so.count()) {
    await so.click();
    await T2.waitForTimeout(1200);
  }
  await T1.waitForTimeout(800);
  console.log(
    "T1 after T2's sign-out:",
    (await T1.locator("body").innerText()).replace(/\s+/g, " ").slice(0, 80),
  );
  const before = fs.readFileSync("r6/api.log", "utf8").length;
  await T2.getByLabel("E-mail").fill("owner-b@example.test");
  await T2.getByRole("button", { name: "Send sign-in link" }).click();
  let link;
  for (let i = 0; i < 30 && !link; i++) {
    await T2.waitForTimeout(500);
    link = (fs
      .readFileSync("r6/api.log", "utf8")
      .slice(before)
      .match(/http:\/\/127\.0\.0\.1:5199\/auth\/callback#token=\S+/) || [])[0];
  }
  await T2.goto(link, { waitUntil: "networkidle" });
  await T2.waitForTimeout(1500);
  console.log("T2 now:", (await T2.locator("body").innerText()).replace(/\s+/g, " ").slice(0, 100));
  await T1.bringToFront();
  await T1.waitForTimeout(1500);
  console.log("T1 now:", (await T1.locator("body").innerText()).replace(/\s+/g, " ").slice(0, 160));
  const ap = T1.getByRole("button", { name: "Approve this version" });
  console.log("T1 offers Approve:", await ap.count());
  if (await ap.count()) {
    await ap.click();
    await T1.waitForTimeout(1500);
    console.log(
      "T1 after approve:",
      (await T1.locator("body").innerText()).replace(/\s+/g, " ").slice(0, 200),
    );
  }
  await T1.screenshot({ path: "r6/tabs2-T1.png" });
  console.log(posts.join("\n"));
  await c.storageState({ path: "r6/state-b.json" });
  await b.close();
})();
