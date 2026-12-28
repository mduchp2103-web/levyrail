const { chromium } = require("playwright");
(async () => {
  const b = await chromium.launch();
  for (const port of [5196, 5198]) {
    const out = [];
    for (let i = 0; i < 3; i++) {
      const c = await b.newContext({ viewport: { width: 1280, height: 800 } });
      await c.addInitScript(() => {
        sessionStorage.setItem("lr-splash", "1");
        addEventListener("pagereveal", (e) => {
          if (!e.viewTransition) return;
          const t = performance.now();
          e.viewTransition.finished.then(() => {
            sessionStorage.setItem("vtms", String(Math.round(performance.now() - t)));
            sessionStorage.setItem(
              "anims",
              JSON.stringify(
                document
                  .getAnimations()
                  .map(
                    (a) => a.effect && a.effect.pseudoElement + " " + a.effect.getTiming().duration,
                  ),
              ),
            );
          });
          requestAnimationFrame(() =>
            sessionStorage.setItem(
              "anims0",
              JSON.stringify(
                document
                  .getAnimations()
                  .filter((a) => a.effect && a.effect.pseudoElement)
                  .map((a) => a.effect.pseudoElement + "=" + a.effect.getTiming().duration),
              ),
            ),
          );
        });
      });
      const p = await c.newPage();
      await p.goto(`http://127.0.0.1:${port}/faq.html`);
      await p.waitForTimeout(600);
      await p.locator("header a, footer a", { hasText: "Compare" }).first().click();
      await p.waitForTimeout(1200);
      out.push(
        await p.evaluate(
          () => sessionStorage.getItem("vtms") + "ms " + sessionStorage.getItem("anims0"),
        ),
      );
      await c.close();
    }
    console.log(port, out.join("\n      "));
  }
  await b.close();
})();
