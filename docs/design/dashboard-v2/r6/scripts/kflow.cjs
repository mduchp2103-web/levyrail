// Keyboard-only decision flows on an action page; logs focus after each step and live-region text.
const { chromium } = require("playwright");
const { BASE, stubTurnstile } = require("./lib.cjs");
const [id, flow, w] = process.argv.slice(2);
(async () => {
  const b = await chromium.launch();
  const W = +(w || 1280);
  const c = await b.newContext({
    storageState: "r6/state-a.json",
    viewport: { width: W, height: W < 500 ? 844 : 900 },
  });
  await stubTurnstile(c);
  const p = await c.newPage();
  await p.addInitScript(() => {
    sessionStorage.setItem("lr-splash", "1");
    window.__live = [];
    new MutationObserver((ms) => {
      for (const m of ms) {
        const el = m.target.nodeType === 1 ? m.target : m.target.parentElement;
        const lr = el && el.closest("[aria-live],[role=status],[role=alert],output");
        if (lr)
          window.__live.push(
            (lr.getAttribute("role") || "") +
              "/" +
              (lr.getAttribute("aria-live") || "") +
              ": " +
              lr.innerText.trim().slice(0, 100),
          );
      }
    }).observe(document, { subtree: true, childList: true, characterData: true });
  });
  await p.goto(BASE + "/actions/" + id, { waitUntil: "networkidle" });
  await p.waitForTimeout(700);
  const where = async (label) =>
    console.log(
      label.padEnd(22),
      await p.evaluate(() => {
        const e = document.activeElement;
        return e === document.body
          ? "(body)"
          : e.tagName.toLowerCase() +
              ":" +
              (e.getAttribute("aria-label") || e.innerText || "")
                .trim()
                .slice(0, 50)
                .replace(/\s+/g, " ");
      }),
    );
  const tabTo = async (name) => {
    for (let i = 0; i < 80; i++) {
      await p.keyboard.press("Tab");
      const t = await p.evaluate(() => (document.activeElement.innerText || "").trim());
      if (t.startsWith(name)) return true;
    }
    return false;
  };
  await p.evaluate(() => (window.__live = []));
  if (flow === "approve") {
    await tabTo("Approve");
    await where("on Approve");
    await p.keyboard.press("Enter");
    await p.waitForTimeout(150);
    await where("+150ms");
    await p.waitForTimeout(2500);
    await where("after answer");
  }
  if (flow === "reject") {
    await tabTo("Reject");
    await where("on Reject");
    await p.keyboard.press("Enter");
    await p.waitForTimeout(400);
    await where("after Enter");
    await p.keyboard.press("Escape");
    await p.waitForTimeout(300);
    await where("after Escape");
    await tabTo("Reject");
    await p.keyboard.press("Enter");
    await p.waitForTimeout(300);
    await tabTo("Confirm");
    await where("on Confirm");
    await p.keyboard.press("Enter");
    await p.waitForTimeout(2500);
    await where("after answer");
  }
  if (flow === "cancel") {
    await tabTo("Cancel this action");
    await where("on Cancel");
    await p.keyboard.press("Enter");
    await p.waitForTimeout(400);
    await where("after Enter");
    console.log((await p.locator("main").innerText()).slice(-400));
  }
  console.log("live:", JSON.stringify([...new Set(await p.evaluate(() => window.__live))]));
  await p.screenshot({ path: `r6/kflow-${flow}.png` });
  await b.close();
})();
