// Test-only HTTPS front for wordpress-fake (which speaks HTTP on 127.0.0.1): a self-signed
// certificate for `localhost`, every request passed through unchanged, and the fake's own origin
// in response bodies rewritten to this front, so REST links and public pages are HTTPS on the
// site's host as on a real site. Nothing else is altered; a response the fake never sends is
// never sent here either (a dropped write stays a timeout).
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";

export async function startHttpsFront(fakeOrigin: string) {
  const dir = mkdtempSync(join(tmpdir(), "levyrail-e2e-"));
  let cert: string;
  let key: string;
  try {
    execFileSync(
      "openssl",
      [
        ...["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1"],
        ...["-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"],
        ...["-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem")],
      ],
      { stdio: "ignore" },
    );
    cert = readFileSync(join(dir, "cert.pem"), "utf8");
    key = readFileSync(join(dir, "key.pem"), "utf8");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  let origin = "";
  const server = createServer({ cert, key }, (req, res) => {
    const upstream = request(
      new URL(req.url ?? "/", fakeOrigin),
      { method: req.method ?? "GET", headers: { ...req.headers, host: new URL(fakeOrigin).host } },
      (up) => {
        const chunks: Buffer[] = [];
        up.on("data", (c: Buffer) => chunks.push(c));
        up.on("end", () => {
          const body = Buffer.from(
            Buffer.concat(chunks).toString("utf8").replaceAll(fakeOrigin, origin),
          );
          const headers = { ...up.headers, "content-length": String(body.length) };
          delete headers["transfer-encoding"];
          res.writeHead(up.statusCode ?? 502, headers).end(body);
        });
        up.on("error", () => res.destroy());
      },
    );
    upstream.on("error", () => res.destroy());
    res.on("close", () => upstream.destroy());
    req.pipe(upstream);
  });
  server.listen(0);
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  origin = `https://localhost:${String(address.port)}`;
  return {
    ca: cert,
    origin,
    close: async () => {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}
