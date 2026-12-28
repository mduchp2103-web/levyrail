// The dashboard's verification page, signed in, with the verification answered from the page's own test fixture.
const { chromium } = require("playwright");
const { BASE, stubTurnstile } = require("./lib.cjs");
const AXE = "/root/.npm/_npx/8003d8991b0d346b/node_modules/axe-core/axe.min.js";
const done = (id, over) => ({
  verification_id: id,
  state: "done",
  type: "notion.update_page",
  provider: "notion",
  account: "01940000-0000-7000-8000-00000000ac01",
  object_id: "1f2e3d4c5b6a",
  since: "2026-12-23T09:00:00.000Z",
  since_by: "caller",
  tier: "lite",
  verdict: "VERIFIED",
  code: null,
  failed: null,
  counts: { properties_checked: 3 },
  matched_by: "reported",
  duplicate_of: null,
  rechecks_of: null,
  external: null,
  cost: { state: "known", amount_micros: "0" },
  signature: { kid: "lr-2026-12", jws: "aGVhZA.cGF5bG9hZA.c2ln" },
  created_at: "2026-12-23T11:59:00.000Z",
  decided_at: "2026-12-23T11:59:02.000Z",
  ...over,
});
const C = {
  "0194d000-0000-7000-8000-0000000000a1": {},
  "0194d000-0000-7000-8000-0000000000a2": { verdict: "MISMATCH", code: "title", failed: "title" },
  "0194d000-0000-7000-8000-0000000000a3": { verdict: "NOT_FOUND", code: "page_not_found" },
  "0194d000-0000-7000-8000-0000000000a4": { verdict: "UNVERIFIABLE", code: "read_truncated" },
  "0194d000-0000-7000-8000-0000000000a5": { verdict: "PENDING", code: "pending" },
};
(async () => {
  const b = await chromium.launch();
  const w = +(process.argv[2] || 390);
  const c = await b.newContext({
    storageState: "r6/state-a.json",
    viewport: { width: w, height: 844 },
    isMobile: w < 500,
    hasTouch: w < 500,
    deviceScaleFactor: 2,
  });
  await stubTurnstile(c);
  await c.addInitScript(() => sessionStorage.setItem("lr-splash", "1"));
  await c.route(/\/v1\/verifications\/[^/]+(\/.*)?$/, async (r) => {
    const u = new URL(r.request().url());
    const [, , , id, rest] = u.pathname.split("/");
    if (!rest && C[id]) {
      const real = await r.fetch();
      const h = { ...real.headers(), "content-type": "application/json" };
      delete h["content-length"];
      return r.fulfill({ status: 200, headers: h, body: JSON.stringify(done(id, C[id])) });
    }
    return r.continue();
  });
  const p = await c.newPage();
  const n = { a1: "verified", a2: "mismatch", a3: "notfound", a4: "unverifiable", a5: "pending" };
  for (const id of Object.keys(C)) {
    await p.goto(`${BASE}/v/${id}`, { waitUntil: "networkidle" });
    await p.waitForTimeout(800);
    await p.addScriptTag({ path: AXE });
    const v = await p.evaluate(async () =>
      (
        await axe.run(document.querySelector("main"), {
          runOnly: ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"],
        })
      ).violations.map((v) => v.id + " " + v.nodes[0].html.slice(0, 70)),
    );
    const ov = await p.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    console.log(
      `${w} ${n[id.slice(-2)]}: axe=${v.length ? v.join(" | ") : "clean"} ov=${ov}\n   ${(await p.locator("main").innerText()).replace(/\s+/g, " ").slice(0, 420)}`,
    );
    await p.screenshot({ path: `r6/vpage-${w}-${n[id.slice(-2)]}.png`, fullPage: true });
  }
  await b.close();
})();
