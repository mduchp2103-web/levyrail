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
  const net = [];
  p.on("response", (r) => {
    if (r.request().method() !== "GET")
      net.push(r.request().method() + " " + new URL(r.url()).pathname + " " + r.status());
  });
  await p.goto(BASE + "/overview", { waitUntil: "networkidle" });
  await p.locator("button", { hasText: "Pause all agents" }).first().click();
  await p.waitForTimeout(500);
  const d = p.getByRole("dialog");
  console.log((await d.innerText()).replace(/\s+/g, " "));
  console.log(
    await d.evaluate((e) =>
      [...e.querySelectorAll("button,input,textarea")]
        .map(
          (x) =>
            x.tagName +
            ":" +
            (x.innerText || x.getAttribute("aria-label") || x.name) +
            (x.disabled ? "[disabled]" : ""),
        )
        .join(" | "),
    ),
  );
  await d.getByRole("button", { name: "Pause all agents" }).click();
  await p.waitForTimeout(1500);
  console.log("after:", (await p.locator("body").innerText()).replace(/\s+/g, " ").slice(0, 300));
  console.log(net);
  await p.screenshot({ path: "r6/pause.png" });
  await b.close();
})();
