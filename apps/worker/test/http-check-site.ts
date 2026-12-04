// Test-only HTTPS server for `http_check` (docs/lev-013/spec.md §5): a self-signed certificate for
// the test hosts and a few fixed routes. It records every request it receives, so a test can
// prove that nothing was sent (a refused hop) and what was never sent (credentials, cookies).
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { IncomingHttpHeaders } from "node:http";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const CHECK_HOSTS = ["shop-a.example", "shop-b.example", "private.example"] as const;
export const ORDER_BODY = "order 1234: shipped ✓ — Zażółć";
export const BIG = 4096;

export async function startHttpCheckSite() {
  const dir = mkdtempSync(join(tmpdir(), "levyrail-http-check-"));
  let cert: string;
  let key: string;
  try {
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "1",
        "-subj",
        "/CN=levyrail-test",
        "-addext",
        `subjectAltName=${CHECK_HOSTS.map((h) => `DNS:${h}`).join(",")}`,
        "-keyout",
        join(dir, "key.pem"),
        "-out",
        join(dir, "cert.pem"),
      ],
      { stdio: "ignore" },
    );
    cert = readFileSync(join(dir, "cert.pem"), "utf8");
    key = readFileSync(join(dir, "key.pem"), "utf8");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const seen: { host: string; path: string; headers: IncomingHttpHeaders }[] = [];
  let port = 0;
  const server = createServer({ cert, key }, (req, res) => {
    const host = (req.headers.host ?? "").split(":")[0] ?? "";
    const path = req.url ?? "/";
    seen.push({ host, path, headers: req.headers });
    const to = (location: string) => res.writeHead(302, { location }).end();
    if (path.startsWith("/orders/")) {
      // Each tenant's shop answers with its own host in the body.
      res.writeHead(200, { "content-type": "text/plain" }).end(`${ORDER_BODY} @${host}`);
    } else if (path === "/created") res.writeHead(201).end("made");
    else if (path === "/missing") res.writeHead(404).end("nothing here");
    else if (path === "/moved") to("/orders/1");
    else if (path === "/to-other-host") to(`https://shop-b.example:${String(port)}/orders/1`);
    else if (path === "/to-private") to(`https://private.example:${String(port)}/orders/1`);
    else if (path === "/to-http") to(`http://${host}:${String(port)}/orders/1`);
    else if (path === "/loop") to("/loop");
    else if (path === "/exact") res.writeHead(200).end("x".repeat(BIG));
    else if (path === "/big") res.writeHead(200).end("x".repeat(BIG + 1));
    else if (path === "/hang") return;
    else res.writeHead(500).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  port = address.port;
  return {
    ca: cert,
    seen,
    url: (host: string, path: string) => `https://${host}:${String(port)}${path}`,
    close: async () => {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}

/** DNS for the tests: the shops on loopback, one host on a private address. */
export const checkLookup = (host: string) => {
  const table: Record<string, string> = {
    "shop-a.example": "127.0.0.1",
    "shop-b.example": "127.0.0.1",
    "private.example": "10.0.0.5",
  };
  const address = table[host];
  return Promise.resolve(address === undefined ? [] : [{ address, family: 4 }]);
};
