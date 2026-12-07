import { req } from "./lib.mjs";
import fs from "node:fs";
const st = JSON.parse(fs.readFileSync("state.json","utf8"));
const { A, B } = st;
const run = Math.random().toString(36).slice(2, 8);
const exp = new Date(Date.now() + 3600e3).toISOString();
const act = await req("/v1/actions", { bearer: A.key, headers: { "Idempotency-Key": `"c2-${run}"` }, body: { type: "http.request", execution_mode: "delegated", payload: { method: "GET", url: "https://example.com/levyrail-e2e", summary: "C2 staging check" }, estimate: { amount_micros: "1000", currency: "USD" }, expires_at: exp } });
const id = act.json.action_id; const hash = act.json.snapshot_hash;
console.log("A propose", act.status, "authorization:", JSON.stringify(act.json.authorization ?? act.json.policy));
const unknown = "0190f5d2-0000-7000-8000-00000000e2e0";
const norm = (t, i) => t.replaceAll(i, "<ID>");
const cmp = async (label, mk) => {
  const a = await mk(id), u = await mk(unknown);
  console.log(label, a.status, u.status, "bodies equal (id masked):", norm(a.text, id) === norm(u.text, unknown), "| A-self:", (await (async()=>{const s=await mk(id,true);return s.status})()));
};
const get = (i, own) => req(`/v1/actions/${i}`, { bearer: own ? A.key : B.key });
const rec = (i, own) => req(`/v1/actions/${i}/receipt`, { bearer: own ? A.key : B.key });
const tok = (i, own) => req(`/v1/actions/${i}/execution-token`, { bearer: own ? A.key : B.key, headers: { "Idempotency-Key": `"c2-${run}-${own?"a":"b"}-${i.slice(-4)}"` }, body: {} });
const dec = (i, own) => req(`/v1/approvals/${i}/decision`, { session: own ? A : B, body: { decision: "approve", snapshot_hash: hash } });
await cmp("B GET action   (A id / unknown id / A self)", get);
await cmp("B GET receipt  ", rec);
const tb = await tok(id, false), tu = await tok(unknown, false);
console.log("B token on A:", tb.status, "unknown:", tu.status, "equal:", norm(tb.text,id)===norm(tu.text,unknown), "| A token before approval:", (await tok(id,true)).status);
const db = await dec(id, false), du = await dec(unknown, false);
console.log("B decision on A:", db.status, "unknown:", du.status, "equal:", norm(db.text,id)===norm(du.text,unknown));
// usage A vs B, kill-switch GET org
const uA = await req("/v1/usage", { bearer: A.key }), uB = await req("/v1/usage", { bearer: B.key });
console.log("usage A used:", uA.json.actions.used, "B used:", uB.json.actions.used);
// B tries to propose a duplicate with A idempotency key? skip
// 3.3 dashboard: B session reading A's action
const bs = await req(`/v1/actions/${id}`, { session: B }); const us = await req(`/v1/actions/${unknown}`, { session: B });
console.log("B session GET A action:", bs.status, "unknown:", us.status, "equal:", norm(bs.text,id)===norm(us.text,unknown));
fs.writeFileSync("state2.json", JSON.stringify({ id, hash }));
