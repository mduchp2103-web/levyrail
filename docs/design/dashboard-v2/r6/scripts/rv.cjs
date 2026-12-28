// The public verification page /rv/<id>, signed out, with C3's signed vectors (TEST keys only).
const { chromium } = require("playwright");
const fs = require("fs");
const BASE = "http://127.0.0.1:5195";
const AXE = "/root/.npm/_npx/8003d8991b0d346b/node_modules/axe-core/axe.min.js";
const V = JSON.parse(
  fs.readFileSync(
    __dirname + "/main/tests/contract/fixtures/verification-receipts/jws.json",
    "utf8",
  ),
);
const jws = (n) => V.cases.find((c) => c.name === n).jws;
const payload = (j) => JSON.parse(Buffer.from(j.split(".")[1], "base64url").toString());
const answer = (j) => {
  const p = payload(j);
  return {
    schema: "levyrail.public_verification.v1",
    verification_id: p.verification_id ?? "0b6f3f0e-6a0e-4c3e-9a51-6b1d2f6e1b01",
    type: p.type ?? "notion.create_page",
    provider: p.provider ?? "notion",
    verdict: p.verdict ?? "VERIFIED",
    since: p.since ?? "2026-12-24T12:00:00.000Z",
    checks: p.checks ?? [],
    tier: p.tier ?? "lite",
    object_sha256:
      p.object_sha256 ?? "5e3f9f6f0c1d2b3a4958677685a4b3c2d1e0f9e8d7c6b5a4938271605f4e3d2c",
    signature: { kid: "k", jws: j },
    published_at: "2026-12-25T10:00:00.000Z",
  };
};
const CASES = [
  ["ok", "valid: an active key"],
  ["mismatch", "valid: MISMATCH with its code and failed"],
  ["unverifiable", "valid: UNVERIFIABLE no_credential, no checks, matched_by null"],
  ["notfound", "valid: NOT_FOUND page_not_found"],
  ["pending", "valid: PENDING pending"],
  ["tampered", "one byte of the payload changed (the verdict)"],
];
(async () => {
  const b = await chromium.launch();
  for (const [w, h, scheme] of [
    [390, 844, "light"],
    [1280, 900, "dark"],
  ]) {
    const c = await b.newContext({
      viewport: { width: w, height: h },
      colorScheme: scheme,
      isMobile: w < 500,
      hasTouch: w < 500,
      deviceScaleFactor: 2,
    });
    await c.route("**/.well-known/levyrail-receipt-keys.json", (r) =>
      r.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(V.jwks.main),
      }),
    );
    for (const [id, name] of CASES)
      await c.route(`**/public/verifications/${id}`, (r) =>
        r.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(answer(jws(name))),
        }),
      );
    const p = await c.newPage();
    await p.addInitScript(() => sessionStorage.setItem("lr-splash", "1"));
    for (const [id] of CASES) {
      await p.goto(`${BASE}/rv/${id}`, { waitUntil: "networkidle" });
      await p.waitForTimeout(900);
      await p.addScriptTag({ path: AXE });
      const v = await p.evaluate(async () =>
        (
          await axe.run(document, {
            runOnly: ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa", "best-practice"],
          })
        ).violations.map((v) => v.impact + " " + v.id + " " + v.nodes[0].html.slice(0, 80)),
      );
      const t = (await p.locator("main").innerText()).replace(/\s+/g, " ");
      const ov = await p.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      console.log(
        `${w}/${scheme} ${id}: axe=${v.length ? v.join(" | ") : "clean"} ov=${ov}\n    ${t.slice(0, 330)}`,
      );
      await p.screenshot({ path: `r6/rv-${w}-${id}.png`, fullPage: true });
    }
    await c.close();
  }
  await b.close();
})();
