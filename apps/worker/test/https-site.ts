// Test-only HTTPS front for wordpress-fake (which speaks HTTP): a self-signed certificate for the
// test hosts, routing by Host header to a fake site, plus a few hostile routes for the cases whose
// fake modes arrive with #100 (redirect chains, http redirect, oversized body, hang, other marker).
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const HOSTS = ["a.example", "b.example"] as const;

export async function startHttpsSite(fakeOrigin: string, siteOf: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "levyrail-https-"));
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
        `subjectAltName=${HOSTS.map((h) => `DNS:${h}`).join(",")}`,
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
  const server = createServer({ cert, key }, (req, res) => {
    const host = (req.headers.host ?? "").split(":")[0] ?? "";
    const path = req.url ?? "/";
    const chain = /^\/redirect-chain\/(\d+)$/.exec(path);
    if (chain) {
      res.writeHead(302, { location: `/redirect-chain/${String(Number(chain[1]) + 1)}` }).end();
      return;
    }
    if (path.startsWith("/to-http")) {
      res.writeHead(302, { location: `http://${host}/published/1/` }).end();
      return;
    }
    if (path === "/big") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("x".repeat(2 * 1024 * 1024 + 1));
      return;
    }
    if (path === "/hang") return; // never answers
    if (path === "/text-mention") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(
        '<html><head><title>Title</title></head><body class="home"><p>see postid-1 here</p></body></html>',
      );
      return;
    }
    if (path === "/other-marker") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end('<html><head><title>Title</title></head><body class="postid-999"></body></html>');
      return;
    }
    const site = siteOf[host];
    if (site === undefined) {
      res.writeHead(421).end();
      return;
    }
    const upstream = httpRequest(new URL(`/${site}${path}`, fakeOrigin), (up) => {
      // The fake's redirects and links point at its own origin; pass them through unchanged.
      res.writeHead(up.statusCode ?? 502, up.headers);
      up.pipe(res);
    });
    upstream.on("error", () => res.destroy());
    upstream.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return {
    ca: cert,
    port: address.port,
    url: (host: string, path: string) => `https://${host}:${String(address.port)}${path}`,
    close: async () => {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}

/** DNS for the tests: the two site hosts on loopback, plus hosts on hostile addresses. */
export const testLookup = (host: string) => {
  const table: Record<string, string> = {
    "a.example": "127.0.0.1",
    "b.example": "127.0.0.1",
    "linklocal.example": "169.254.169.254",
    "private.example": "10.0.0.5",
    "metadata.example": "169.254.169.254",
    "metadata6.example": "fd00:ec2::254",
  };
  const address = table[host];
  return Promise.resolve(address === undefined ? [] : [{ address, family: 4 }]);
};
