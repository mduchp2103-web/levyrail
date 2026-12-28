// axe-core (WCAG 2.2 A/AA) on each page, light and dark, 1280 and 390.
const { chromium } = require("playwright");
const { BASE, stubTurnstile } = require("./lib.cjs");
const AXE = "/root/.npm/_npx/8003d8991b0d346b/node_modules/axe-core/axe.min.js";
const pages = (
  process.argv[2] ||
  "/overview,/approvals,/activity,/agents,/actions/ID,/budget,/policy,/settings/api-keys,/settings/members,/settings/notifications,/connectors,/install,/report,/account/profile,/verified-rate,/start"
).split(",");
const id = require("fs").readFileSync("r6/first-id.txt", "utf8").trim();
(async () => {
  const b = await chromium.launch();
  const out = {};
  for (const [w, h, scheme] of [
    [1280, 900, "light"],
    [390, 844, "dark"],
  ]) {
    const c = await b.newContext({
      storageState: "r6/state-a.json",
      viewport: { width: w, height: h },
      colorScheme: scheme,
      isMobile: w < 500,
      hasTouch: w < 500,
    });
    await stubTurnstile(c);
    const p = await c.newPage();
    await p.addInitScript(() => sessionStorage.setItem("lr-splash", "1"));
    for (const path0 of pages) {
      const path = path0.replace("ID", id);
      await p.goto(BASE + path, { waitUntil: "networkidle" });
      await p.waitForTimeout(700);
      await p.addScriptTag({ path: AXE });
      const r = await p.evaluate(async () => {
        const r = await axe.run(document, {
          runOnly: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"],
        });
        return r.violations.map((v) => ({
          id: v.id,
          impact: v.impact,
          n: v.nodes.length,
          t: v.nodes
            .slice(0, 3)
            .map(
              (n) =>
                n.target.join(" ") +
                " :: " +
                (n.failureSummary || "").split("\n").slice(1, 2).join(""),
            ),
        }));
      });
      const key = `${w}/${scheme} ${path0} -> ${new URL(p.url()).pathname}`;
      out[key] = r;
      console.log(key, r.length ? "" : "clean");
      for (const v of r)
        console.log("   ", v.impact, v.id, "x" + v.n, JSON.stringify(v.t).slice(0, 400));
    }
    await c.close();
  }
  require("fs").writeFileSync("r6/axe.json", JSON.stringify(out, null, 1));
  await b.close();
})();
