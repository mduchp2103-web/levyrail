// Local forwarder for the staging journey: /internal/* goes to the API host (the proxy puts the E2E
// secret on that host's requests), everything else to the dashboard origin. Nothing is logged but
// method, path and status.
import { createServer } from "node:http";
const WEB = "https://app.levyrail.com";
const API = "https://levyrail-api.onrender.com";
const server = createServer(async (req, res) => {
  const internal = /^\/(internal\/|health|ready)/.test(req.url ?? "");
  const target = (internal ? API : WEB) + req.url;
  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (["host", "connection", "content-length", "accept-encoding"].includes(k)) continue;
    headers[k] = Array.isArray(v) ? v.join(", ") : v;
  }
  if ((req.url ?? "").startsWith("/internal/")) headers.authorization = "Bearer proxy-injected";
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = chunks.length ? Buffer.concat(chunks) : undefined;
  try {
    const r = await fetch(target, { method: req.method, headers, body: ["GET", "HEAD"].includes(req.method) ? undefined : body, redirect: "manual" });
    const out = {};
    r.headers.forEach((v, k) => { if (!["content-encoding", "content-length", "transfer-encoding", "connection"].includes(k)) out[k] = v; });
    const setc = r.headers.getSetCookie?.() ?? [];
    if (setc.length) out["set-cookie"] = setc;
    res.writeHead(r.status, out);
    res.end(Buffer.from(await r.arrayBuffer()));
    process.stderr.write(`${req.method} ${(req.url ?? "").split("?")[0]} -> ${r.status}${internal ? " (api)" : ""}\n`);
  } catch (e) {
    process.stderr.write(`${req.method} ${(req.url ?? "").split("?")[0]} -> shim error ${e?.cause?.code ?? e?.message}\n`);
    res.writeHead(502); res.end("bad gateway");
  }
});
server.listen(18080, "127.0.0.1", () => process.stderr.write("shim up\n"));
