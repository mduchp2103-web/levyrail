// Test-only HTTPS server standing in for the providers of the connector read (F1 spec §8.2): a
// self-signed certificate for the provider hosts and routes a test sets. It records every
// request, so a test can prove what was sent, to which host, and that nothing else was.
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { IncomingHttpHeaders } from "node:http";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const PROVIDER_HOSTS = [
  "api.stripe.com",
  "api.notion.com",
  "slack.com",
  "api.webflow.com",
  "oauth2.googleapis.com",
  "searchconsole.googleapis.com",
  "a-shop.myshopify.com",
  "b-shop.myshopify.com",
  "evil.myshopify.com",
  "us19.api.mailchimp.com",
  "us2.api.mailchimp.com",
  "shop.example.com",
  "store.example.org",
] as const;

export type Answer =
  | {
      status: number;
      json: unknown;
      /** Extra response headers (a WooCommerce store's `Date`, `X-WP-TotalPages`); a list repeats one. */
      headers?: Record<string, string | string[]>;
      /** `false`: no `Date` header at all. */
      sendDate?: false;
    }
  | { status: number; text: string }
  | { redirect: string }
  | "hang";

export async function startConnectorSite() {
  const dir = mkdtempSync(join(tmpdir(), "levyrail-connector-"));
  let cert: string;
  let key: string;
  try {
    execFileSync(
      "openssl",
      [
        ...["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1"],
        ...["-subj", "/CN=levyrail-test", "-addext"],
        `subjectAltName=${PROVIDER_HOSTS.map((h) => `DNS:${h}`).join(",")}`,
        ...["-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem")],
      ],
      { stdio: "ignore" },
    );
    cert = readFileSync(join(dir, "cert.pem"), "utf8");
    key = readFileSync(join(dir, "key.pem"), "utf8");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const seen: {
    method: string;
    host: string;
    path: string;
    headers: IncomingHttpHeaders;
    /** The request body as sent (a form of the token exchange); empty for a GET. */
    body: string;
  }[] = [];
  /** `"<host> <path with query>"` → the answer; anything else is 404. */
  const routes = new Map<string, Answer>();
  const server = createServer({ cert, key }, (req, res) => {
    const host = (req.headers.host ?? "").split(":")[0] ?? "";
    const path = req.url ?? "/";
    const entry = { method: req.method ?? "", host, path, headers: req.headers, body: "" };
    seen.push(entry);
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      entry.body += chunk;
    });
    req.on("end", () => {
      const a = routes.get(`${host} ${path}`);
      if (a === "hang") return;
      if (a === undefined) res.writeHead(404, { "content-type": "application/json" }).end("{}");
      else if ("redirect" in a) res.writeHead(302, { location: a.redirect }).end();
      else if ("json" in a) {
        if (a.sendDate === false) res.sendDate = false;
        res
          .writeHead(a.status, { "content-type": "application/json", ...a.headers })
          .end(JSON.stringify(a.json));
      } else res.writeHead(a.status).end(a.text);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return {
    ca: cert,
    port: address.port,
    seen,
    routes,
    close: async () => {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}

/** DNS for the tests: every provider host on loopback. */
export const providerLookup = (host: string) =>
  Promise.resolve(
    (PROVIDER_HOSTS as readonly string[]).includes(host)
      ? [{ address: "127.0.0.1", family: 4 }]
      : [],
  );
