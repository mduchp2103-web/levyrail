import { req } from "./lib.mjs";
import fs from "node:fs";
const { A, B } = JSON.parse(fs.readFileSync("state.json","utf8"));
const run = Math.random().toString(36).slice(2, 8);
const exp = () => new Date(Date.now() + 3600e3).toISOString();
let n = 0;
const propose = (k) => req("/v1/actions", { bearer: k, headers: { "Idempotency-Key": `"c2-ks-${run}-${n++}"` }, body: { type: "http.request", execution_mode: "delegated", payload: { method: "GET", url: "https://example.com/levyrail-e2e", summary: "C2 kill switch check" }, estimate: { amount_micros: "1000", currency: "USD" }, expires_at: exp() } });
const code = (r) => `${r.status} ${r.json?.code ?? ""}${r.json?.scope ? " scope=" + r.json.scope : ""}`;
const usage = async (k) => (await req("/v1/usage", { bearer: k })).json.actions.used;
const uA0 = await usage(A.key);
console.log("baseline: A propose", code(await propose(A.key)), "| B propose", code(await propose(B.key)));
const uA1 = await usage(A.key);
// 1. on for org A (session = human)
const t0 = Date.now();
const on = await req("/v1/kill-switch", { session: A, body: { scope: "org", state: "on", reason: "C2 staging verification §4" } });
console.log("1. org A ON:", on.status, on.text.slice(0, 200));
const p1 = await propose(A.key); const dt = Date.now() - t0;
console.log("2. A agent propose:", code(p1), "| ms from click→blocked:", dt, "| usage A unchanged:", (await usage(A.key)) === uA1);
console.log("3. B agent propose:", code(await propose(B.key)), "| B GET kill-switch:", JSON.stringify((await req("/v1/kill-switch", { bearer: B.key })).json).slice(0, 200));
const off = await req("/v1/kill-switch", { bearer: A.key, body: { scope: "org", state: "off", reason: "agent tries" } });
console.log("4. agent key switches off:", code(off), "| still on:", JSON.stringify((await req("/v1/kill-switch", { bearer: A.key })).json).slice(0, 160));
const off2 = await req("/v1/kill-switch", { session: A, body: { scope: "org", state: "off", reason: "C2 §4 step 5" } });
console.log("5a. org OFF by human:", off2.status);
// second key for A to prove "other key still works"
const k2 = await req("/v1/api-keys", { session: A, body: { kind: "agent", agent_name: "a-second" } });
const K2 = k2.json.key;
const keyOn = await req("/v1/kill-switch", { session: A, body: { scope: "api_key", api_key_id: A.keyId, state: "on", reason: "C2 §4 step 5" } });
console.log("5b. key A1 ON:", keyOn.status, "| A1 propose:", code(await propose(A.key)), "| A2 propose:", code(await propose(K2)));
const keyOff = await req("/v1/kill-switch", { session: A, body: { scope: "api_key", api_key_id: A.keyId, state: "off", reason: "C2 §4 step 6" } });
console.log("6. key A1 OFF:", keyOff.status, "| A1 propose:", code(await propose(A.key)), "| A2:", code(await propose(K2)));
console.log("   GET:", JSON.stringify((await req("/v1/kill-switch", { bearer: A.key })).json).slice(0, 400));
// leave org ON for restart check step 7? prepare: switch on and report
const on2 = await req("/v1/kill-switch", { session: A, body: { scope: "org", state: "on", reason: "C2 §4 step 7 (restart check)" } });
console.log("7. org A left ON for restart check:", on2.status, "| A propose:", code(await propose(A.key)));
