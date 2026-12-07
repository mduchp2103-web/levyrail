import { req } from "./lib.mjs";
import fs from "node:fs";
const st = JSON.parse(fs.readFileSync("state.json","utf8"));
const b = await req("/v1/budget", { bearer: st.A.key });
console.log("budget", b.status, b.text.slice(0, 600));
const w = await req("/v1/wallets/limits", { bearer: st.A.key });
console.log("limits", w.status, w.text.slice(0, 400));
const p = await req("/v1/policy", { bearer: st.A.key });
console.log("policy", p.status, p.text.slice(0, 400));
