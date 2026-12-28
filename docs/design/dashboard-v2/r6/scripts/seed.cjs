// Seeds one org: an agent key (through the session), then N generic proposals waiting for approval.
const { chromium } = require("playwright");
const { BASE } = require("./lib.cjs");
const [name, n] = [process.argv[2], +process.argv[3] || 6];
(async () => {
  const b = await chromium.launch();
  const c = await b.newContext({ storageState: `r6/state-${name}.json` });
  const pg = await c.newPage();
  await pg.goto(BASE + "/privacy");
  const j = await pg.evaluate(async (nm) => {
    const csrf = document.cookie.match(/__Host-levyrail_csrf=([^;]+)/)[1];
    const r = await fetch("/v1/api-keys", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        "x-csrf-token": csrf,
      },
      body: JSON.stringify({ kind: "agent", agent_name: "Writer-" + nm }),
    });
    return { status: r.status, ...(await r.json()) };
  }, name);
  console.log("key", j.status, Object.keys(j));
  const key = j.key || j.api_key || j.secret;
  const types = [
    "custom.publish_post",
    "custom.send_campaign",
    "custom.create_invoice",
    "custom.post_message",
    "custom.update_contact",
    "custom.raise_ad_budget",
  ];
  for (let i = 0; i < n; i++) {
    const res = await fetch(BASE + "/v1/actions", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer " + key,
        "idempotency-key": `"seed-${name}-${i}-${Date.now()}"`,
      },
      body: JSON.stringify({
        type: types[i % types.length],
        payload: { title: "Item " + (i + 1) + " for " + name, body: "Seed text " + i },
        estimate: { amount_micros: String(15000 * (i + 1)), currency: "USD" },
        expires_at: new Date(Date.now() + 3 * 864e5).toISOString(),
      }),
    });
    const t = await res.json();
    console.log(
      res.status,
      t.action_id || JSON.stringify(t).slice(0, 200),
      t.policy && t.policy.decision,
    );
  }
  require("fs").writeFileSync(`r6/key-${name}.txt`, key || "");
  await b.close();
})();
