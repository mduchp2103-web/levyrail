import { req } from "./lib.mjs";
const run = Math.random().toString(36).slice(2, 8);
const known = `c2-s3-a-${run}@example.com`;
// step 6: known (signed up before? use an address that signed up today: state exists) vs unknown
const st = JSON.parse((await import("node:fs")).readFileSync("state.json","utf8"));
const times = [];
const mk = async (e) => { const r = await req("/v1/auth/magic-link", { body: { email: e, turnstile_token: "fake-human-token" } }); return r; };
const u = await mk(`c2-unknown-${run}@example.com`);
const out = [];
console.log("6. unknown address:", u.status, u.text, u.ms + "ms");
// existing account address: sign-in of the s2ip account (c2-ip-...) not known to me; use journey-like: a freshly verified one from s2ip is lost; use existing org's email through session
const me = await req("/v1/session", { session: st.A });
const knownEmail = me.json.user.email;
const k = await mk(knownEmail);
console.log("6. known address:  ", k.status, k.text, k.ms + "ms", "| same body:", k.text === u.text);
// step 9: rate limit per email
const email = `c2-rl-${run}@example.com`;
let first429 = null, sent = 0;
for (let i = 1; i <= 15; i++) {
  const r = await mk(email);
  if (r.status === 429) { first429 = { i, retryAfter: r.headers.get("retry-after"), rl: r.headers.get("ratelimit-limit"), body: r.text.slice(0, 160) }; break; }
  sent++;
}
console.log("9. accepted before 429:", sent, first429);
const box = await req(`/internal/e2e/outbox?to=${encodeURIComponent(email)}`, { bearer: "x" });
console.log("   outbox has a message:", box.status);
// 7 turnstile: human check is fake → token missing/invalid
const t1 = await req("/v1/auth/magic-link", { body: { email: `c2-t-${run}@example.com` } });
const t2 = await req("/v1/auth/magic-link", { body: { email: `c2-t-${run}@example.com`, turnstile_token: "" } });
console.log("7. (fake human check) no token:", t1.status, t1.json?.code, "| empty token:", t2.status, t2.json?.code);
