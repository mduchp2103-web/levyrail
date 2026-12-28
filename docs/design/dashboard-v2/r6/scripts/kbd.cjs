// Keyboard only: Tab through a page, record each stop and whether a focus mark is drawn.
const { chromium } = require("playwright");
const { BASE, stubTurnstile } = require("./lib.cjs");
const id = require("fs").readFileSync("r6/first-id.txt", "utf8").trim();
const [paths, w, scheme] = [
  (process.argv[2] || "/overview").split(","),
  +(process.argv[3] || 1280),
  process.argv[4] || "light",
];
(async () => {
  const b = await chromium.launch();
  const c = await b.newContext({
    storageState: "r6/state-a.json",
    viewport: { width: w, height: w < 500 ? 844 : 900 },
    colorScheme: scheme,
  });
  await stubTurnstile(c);
  const p = await c.newPage();
  p.on("response", (r) => {
    if (r.status() >= 400) console.log("HTTP", r.status(), r.url().replace(BASE, ""));
  });
  await p.addInitScript(() => sessionStorage.setItem("lr-splash", "1"));
  for (const path0 of paths) {
    const path = path0.replace("ID", id);
    await p.goto(BASE + path, { waitUntil: "networkidle" });
    await p.waitForTimeout(600);
    const seen = [];
    let first = null;
    for (let i = 0; i < 80; i++) {
      await p.keyboard.press("Tab");
      await p.waitForTimeout(40);
      const s = await p.evaluate(() => {
        const e = document.activeElement;
        if (!e || e === document.body) return null;
        const cs = getComputedStyle(e);
        const r = e.getBoundingClientRect();
        const name = (
          e.getAttribute("aria-label") ||
          e.innerText ||
          e.value ||
          e.getAttribute("title") ||
          ""
        )
          .trim()
          .replace(/\s+/g, " ")
          .slice(0, 40);
        const ring =
          (cs.outlineStyle !== "none" && parseFloat(cs.outlineWidth) > 0) ||
          (cs.boxShadow && cs.boxShadow !== "none");
        const hidden =
          r.width < 2 ||
          r.height < 2 ||
          r.bottom < 0 ||
          r.right < 0 ||
          r.left > innerWidth ||
          r.top > innerHeight;
        let covered = false;
        if (!hidden) {
          const t = document.elementFromPoint(
            Math.min(innerWidth - 1, r.left + r.width / 2),
            Math.min(innerHeight - 1, r.top + r.height / 2),
          );
          covered =
            t && !(e === t || e.contains(t) || t.contains(e))
              ? (t.className || t.tagName).toString().slice(0, 40)
              : false;
        }
        return {
          tag: e.tagName.toLowerCase(),
          name,
          ring,
          hidden,
          covered,
          outline: cs.outlineStyle + " " + cs.outlineWidth + " " + cs.outlineColor,
          key:
            e.tagName + "|" + name + "|" + Math.round(r.left) + "," + Math.round(r.top + scrollY),
        };
      });
      if (!s) {
        seen.push("(body)");
        continue;
      }
      if (first && s.key === first) break;
      if (!first) first = s.key;
      seen.push(
        `${s.tag}:${s.name}${s.ring ? "" : " [NO RING]"}${s.hidden ? " [HIDDEN]" : ""}${s.covered ? " [COVERED by " + s.covered + "]" : ""}`,
      );
    }
    console.log(`\n== ${w}/${scheme} ${path0} (${seen.length} stops)`);
    console.log(seen.join("\n"));
  }
  await b.close();
})();
