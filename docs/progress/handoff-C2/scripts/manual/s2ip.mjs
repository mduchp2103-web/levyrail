import { req, signup } from "./lib.mjs";
const run = Math.random().toString(36).slice(2, 8);
for (let i = 1; i <= 12; i++) {
  const email = `c2-ip-${run}+${i}@example.com`;
  const s = await req("/v1/auth/magic-link", { body: { email, turnstile_token: "fake-human-token" } });
  let m; for (let k = 0; k < 20; k++) { m = await req(`/internal/e2e/outbox?to=${encodeURIComponent(email)}`, { bearer: "x" }); if (m.status === 200) break; await new Promise(r => setTimeout(r, 200)); }
  const token = /#token=([A-Za-z0-9_-]{43})/.exec(m.json?.text ?? "")?.[1];
  const v = token ? await req("/v1/auth/magic-link/verify", { body: { token } }) : { status: "no-token(" + s.status + "/" + m.status + ")", json: null, headers: new Headers() };
  console.log(i, "link", s.status, "verify", v.status, v.json?.code ?? "", v.headers.get("retry-after") ?? "", v.headers.get("ratelimit-limit") ?? "");
  if (v.status === 429) break;
}
