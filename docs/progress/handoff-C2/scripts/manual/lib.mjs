const BASE = "http://127.0.0.1:18080";
export async function req(path, { method, bearer, session, body, headers = {} } = {}) {
  const h = { Accept: "application/json", ...headers };
  if (bearer) h.Authorization = `Bearer ${bearer}`;
  if (session) { h.Cookie = session.cookie; if (session.csrf) h["X-CSRF-Token"] = session.csrf; }
  if (body !== undefined) h["Content-Type"] = "application/json";
  const t0 = Date.now();
  const r = await fetch(BASE + path, { method: method ?? (body !== undefined ? "POST" : "GET"), headers: h, body: body !== undefined ? JSON.stringify(body) : undefined, redirect: "manual" });
  const text = await r.text();
  let json; try { json = JSON.parse(text); } catch {}
  return { status: r.status, headers: r.headers, text, json, ms: Date.now() - t0 };
}
export async function signup(email) {
  const s = await req("/v1/auth/magic-link", { body: { email, turnstile_token: "fake-human-token" } });
  if (s.status !== 202) return { fail: s };
  let m;
  for (let i = 0; i < 30; i++) { m = await req(`/internal/e2e/outbox?to=${encodeURIComponent(email)}`, { bearer: "x" }); if (m.status === 200) break; await new Promise(r => setTimeout(r, 200)); }
  const token = /#token=([A-Za-z0-9_-]{43})/.exec(m.json?.text ?? "")?.[1];
  const v = await req("/v1/auth/magic-link/verify", { body: { token } });
  const cookie = v.headers.getSetCookie().map(c => c.split(";")[0]).join("; ");
  return { session: { cookie, csrf: v.json?.csrf_token }, org: v.json?.org?.id, verify: v, cookies: v.headers.getSetCookie() };
}
