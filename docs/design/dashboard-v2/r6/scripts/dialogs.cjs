// Dialogs by keyboard: the command palette (desktop) and the menu sheet (phone). Trap, Escape, return.
const { chromium } = require("playwright");
const { BASE, stubTurnstile } = require("./lib.cjs");
(async () => {
  const b = await chromium.launch();
  const act = (p) =>
    p.evaluate(() => {
      const e = document.activeElement;
      return e === document.body
        ? "(body)"
        : e.tagName.toLowerCase() +
            ":" +
            (e.getAttribute("aria-label") || e.innerText || e.getAttribute("placeholder") || "")
              .trim()
              .slice(0, 30)
              .replace(/\s+/g, " ") +
            (e.closest("[role=dialog],dialog") ? " [in dialog]" : " [OUTSIDE]");
    });
  for (const [w, h, opener] of [
    [1280, 900, "Control+K"],
    [390, 844, "menu"],
  ]) {
    const c = await b.newContext({
      storageState: "r6/state-a.json",
      viewport: { width: w, height: h },
      isMobile: w < 500,
      hasTouch: w < 500,
    });
    await stubTurnstile(c);
    await c.addInitScript(() => sessionStorage.setItem("lr-splash", "1"));
    const p = await c.newPage();
    await p.goto(BASE + "/overview", { waitUntil: "networkidle" });
    await p.waitForTimeout(500);
    let before;
    if (opener === "menu") {
      for (let i = 0; i < 60; i++) {
        await p.keyboard.press("Tab");
        if (
          (await p.evaluate(() =>
            (
              document.activeElement.innerText ||
              document.activeElement.getAttribute("aria-label") ||
              ""
            ).trim(),
          )) === "Menu"
        )
          break;
      }
      before = await act(p);
      await p.keyboard.press("Enter");
    } else {
      before = "(page)";
      await p.keyboard.press("Control+k");
    }
    await p.waitForTimeout(500);
    const dlg = await p.evaluate(() => {
      const d = document.querySelector("[role=dialog],dialog[open]");
      return d
        ? {
            tag: d.tagName,
            modal: d.getAttribute("aria-modal") || (d.matches("dialog:modal") ? "modal" : null),
            name: d.getAttribute("aria-label") || d.getAttribute("aria-labelledby"),
          }
        : null;
    });
    console.log(
      `\n${w} ${opener}: opener focus=${before}; dialog=${JSON.stringify(dlg)}; focus=${await act(p)}`,
    );
    const stops = [];
    for (let i = 0; i < 40; i++) {
      await p.keyboard.press("Tab");
      stops.push(await act(p));
    }
    console.log(
      " Tab x40 outside the dialog:",
      stops.filter((s) => s.includes("OUTSIDE")).length,
      "| distinct:",
      [...new Set(stops)].length,
      "|",
      [...new Set(stops)].slice(0, 6).join(" ; "),
    );
    await p.keyboard.press("Escape");
    await p.waitForTimeout(400);
    console.log(
      " after Escape: dialog open =",
      await p.evaluate(() => !!document.querySelector("[role=dialog],dialog[open]")),
      "; focus =",
      await act(p),
    );
    await p.screenshot({ path: `r6/dlg-${w}.png` });
    await c.close();
  }
  await b.close();
})();
