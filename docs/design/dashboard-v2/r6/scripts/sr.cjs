// Screen-reader view: landmarks, headings, and the accessibility tree of <main>.
const { chromium } = require("playwright");
const { BASE, stubTurnstile } = require("./lib.cjs");
const id = require("fs").readFileSync("r6/first-id.txt", "utf8").trim();
(async () => {
  const b = await chromium.launch();
  const c = await b.newContext({
    storageState: "r6/state-a.json",
    viewport: { width: 1280, height: 900 },
  });
  await stubTurnstile(c);
  const p = await c.newPage();
  await p.addInitScript(() => sessionStorage.setItem("lr-splash", "1"));
  for (const path0 of process.argv[2].split(",")) {
    const path = path0.replace("ID", id);
    await p.goto(BASE + path, { waitUntil: "networkidle" });
    await p.waitForTimeout(700);
    const info = await p.evaluate(() => ({
      title: document.title,
      lang: document.documentElement.lang,
      land: [
        ...document.querySelectorAll(
          "header,nav,main,aside,footer,[role=banner],[role=navigation],[role=main],[role=complementary],[role=contentinfo],[role=region],section[aria-label],section[aria-labelledby]",
        ),
      ].map(
        (e) =>
          (e.getAttribute("role") || e.tagName.toLowerCase()) +
          (e.getAttribute("aria-label") ? "[" + e.getAttribute("aria-label") + "]" : ""),
      ),
      heads: [...document.querySelectorAll("h1,h2,h3,h4,h5,h6,[role=heading]")]
        .filter((e) => e.offsetParent || e.getClientRects().length)
        .map((e) => e.tagName + ":" + e.innerText.trim().slice(0, 40)),
    }));
    console.log(
      `\n== ${path0}  title="${info.title}" lang=${info.lang}\nlandmarks: ${info.land.join(", ")}\nheadings: ${info.heads.join(" | ")}`,
    );
    if (process.argv[3])
      console.log((await p.locator("main").ariaSnapshot()).slice(0, +process.argv[3]));
  }
  await b.close();
})();
