// The public receipt page, signed out, answered from the web tests' own fixture body.
const { chromium } = require("playwright");
const { BASE } = require("./lib.cjs");
const AXE = "/root/.npm/_npx/8003d8991b0d346b/node_modules/axe-core/axe.min.js";
const PUBLIC = {
  schema: "levyrail.public_receipt.v1",
  action_id: "00000000-0000-4000-8000-000000000a01",
  type: "cms.publish_post",
  snapshot: { hash: "a".repeat(64) },
  target: { host: "blog.example" },
  verification: {
    checks: [
      { check: "public_url", result: "pass", checked_at: "2026-12-01T00:00:01Z" },
      { check: "rest_readback", result: "pass", checked_at: "2026-12-01T00:00:02Z" },
    ],
  },
};
(async () => {
  const b = await chromium.launch();
  for (const [w, h, scheme] of [[390, 844, "dark"]]) {
    const c = await b.newContext({
      viewport: { width: w, height: h },
      colorScheme: scheme,
      isMobile: w < 500,
      hasTouch: w < 500,
      deviceScaleFactor: 2,
    });
    await c.route("**/public/receipts/pub_1", (r) =>
      r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(PUBLIC) }),
    );
    const p = await c.newPage();
    await p.addInitScript(() => sessionStorage.setItem("lr-splash", "1"));
    for (const path of ["/r/pub_1", "/r/nope"]) {
      await p.goto(BASE + path, { waitUntil: "networkidle" });
      await p.waitForTimeout(800);
      await p.addScriptTag({ path: AXE });
      const v = await p.evaluate(async () =>
        (
          await axe.run(document, {
            runOnly: ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa", "best-practice"],
          })
        ).violations.map(
          (v) =>
            v.impact +
            " " +
            v.id +
            " " +
            v.nodes[0].html.slice(0, 160) +
            " :: " +
            JSON.stringify(v.nodes[0].any[0] && v.nodes[0].any[0].data),
        ),
      );
      const info = await p.evaluate(() => ({
        title: document.title,
        h: [...document.querySelectorAll("h1,h2,h3")].map(
          (e) => e.tagName + ":" + e.innerText.trim().slice(0, 40),
        ),
        land: [...document.querySelectorAll("header,nav,main,footer")].map((e) =>
          e.tagName.toLowerCase(),
        ),
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      }));
      console.log(
        `${w}/${scheme} ${path}: axe=${v.length ? v.join(" | ") : "clean"}; title="${info.title}"; ${info.land.join(",")}; ${info.h.join(" | ")}; overflow=${info.overflow}`,
      );
      if (path === "/r/pub_1" && w === 1280)
        await p.screenshot({
          path: `r6/pub-${w}-${scheme}${path.replace(/\//g, "_")}.png`,
          fullPage: true,
        });
    }
    await c.close();
  }
  await b.close();
})();
