import { req, signup } from "./lib.mjs";
const run = Math.random().toString(36).slice(2, 8);
const out = {};
const A = await signup(`c2-s3-a-${run}@example.com`);
const B = await signup(`c2-s3-b-${run}@example.com`);
if (A.fail || B.fail) { console.log("signup failed", A.fail?.status, A.fail?.text, B.fail?.status, B.fail?.text); process.exit(0); }
console.log("orgs differ:", A.org !== B.org);
console.log("A cookies attrs:", A.cookies.map(c => c.replace(/=[^;]*/, "=<v>")));
const ka = await req("/v1/api-keys", { session: A.session, body: { kind: "agent", agent_name: "a-agent" } });
const kb = await req("/v1/api-keys", { session: B.session, body: { kind: "agent", agent_name: "b-agent" } });
console.log("keys", ka.status, kb.status);
const KA = ka.json.key, KB = kb.json.key; const KAid = ka.json.id;
const exp = new Date(Date.now() + 3600e3).toISOString();
const act = await req("/v1/actions", { bearer: KA, headers: { "Idempotency-Key": `"c2-${run}-1"` }, body: { type: "http.request", execution_mode: "delegated", payload: { method: "GET", url: "https://example.com/levyrail-e2e", summary: "C2 staging check" }, estimate: { amount_micros: "1000", currency: "USD" }, expires_at: exp } });
console.log("A propose:", act.status, act.text.slice(0, 300));
const id = act.json?.id ?? act.json?.action?.id;
const unknown = "0190f5d2-0000-7000-8000-00000000e2e0";
if (id) {
  const bOnA = await req(`/v1/actions/${id}`, { bearer: KB });
  const bOnU = await req(`/v1/actions/${unknown}`, { bearer: KB });
  console.log("B GET A action:", bOnA.status, "| unknown:", bOnU.status, "| bodies equal modulo instance:", bOnA.text.replaceAll(id, "X") === bOnU.text.replaceAll(unknown, "X"));
  console.log(bOnA.text.slice(0,200));
  const bRec = await req(`/v1/actions/${id}/receipt`, { bearer: KB });
  console.log("B receipt of A:", bRec.status);
  const bTok = await req(`/v1/actions/${id}/execution-token`, { bearer: KB, headers: { "Idempotency-Key": `"c2-${run}-t"` }, body: {} });
  console.log("B token on A:", bTok.status);
  const bDec = await req(`/v1/approvals/${id}/decision`, { session: B.session, body: { decision: "approve", snapshot_hash: "x".repeat(64) } });
  console.log("B decision on A:", bDec.status, bDec.text.slice(0,120));
}
const usageA1 = await req("/v1/usage", { bearer: KA }); const usageB = await req("/v1/usage", { bearer: KB });
console.log("usage A:", usageA1.status, usageA1.text.slice(0,200)); console.log("usage B:", usageB.status, usageB.text.slice(0,200));
for (const p of ["/v1/policy", "/v1/kill-switch"]) { const a = await req(p, { bearer: KA }); const b = await req(p, { bearer: KB }); console.log(p, a.status, b.status, "A has B org?", a.text.includes(B.org), "B has A org?", b.text.includes(A.org)); }
// org_id in body
const inj = await req("/v1/actions", { bearer: KB, headers: { "Idempotency-Key": `"c2-${run}-inj"` }, body: { type: "http.request", execution_mode: "delegated", payload: { method: "GET", url: "https://example.com/levyrail-e2e", summary: "C2 injection probe" }, estimate: { amount_micros: "1000", currency: "USD" }, expires_at: exp, org_id: A.org } });
console.log("B propose with A's org_id:", inj.status, inj.text.slice(0,200));
// dashboard-ish: B session on A's action via session
const bs = await req(`/v1/actions/${id}`, { session: B.session });
console.log("B session GET A action:", bs.status);
import("node:fs").then(fs=>fs.writeFileSync("state.json", JSON.stringify({ A: { cookie: A.session.cookie, csrf: A.session.csrf, org: A.org, key: KA, keyId: KAid }, B: { cookie: B.session.cookie, csrf: B.session.csrf, org: B.org, key: KB, keyId: kb.json.id }, actionId: id })));
