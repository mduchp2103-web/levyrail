// Test-only timestamp authority (ADR-035 §9 Worker): a local HTTPS server that answers the worker's
// own `TimeStampReq` with `openssl ts -reply`, as a throw-away CA and unit made at start (keys in a
// temporary directory, deleted at close; no legal value). Other paths give a recorded or derived
// answer set by the test, a redirect, a body over 64 KiB, or no answer at all.
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingHttpHeaders } from "node:http";
import { type Server, createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TsaPortOptions } from "../src/anchor-tsa.js";

export const TSA_HOST = "tsa.test";
export const FAKE_POLICY = "1.3.6.1.4.1.99999.1";

export interface FakeTsa {
  /** The URL of a path on this authority. */
  readonly url: (path: string) => string;
  /** Development transport settings that reach it on loopback. */
  readonly options: TsaPortOptions;
  /** The throw-away CA of the unit, PEM. */
  readonly trustPem: string;
  /** The unit's throw-away key, PEM: a test re-signs an answer with a genTime of its choosing. */
  readonly unitKeyPem: string;
  /** What `/recorded` answers. */
  recorded: Uint8Array;
  readonly seen: { path: string; url: string; headers: IncomingHttpHeaders; body: Buffer }[];
  readonly close: () => Promise<void>;
}

const ssl = (dir: string, args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "ignore" }); // prettier-ignore

/** An authority whose unit has the subject `unitSubject` (OpenSSL `-subj` form, UTF-8). */
export async function startFakeTsa(unitSubject: string): Promise<FakeTsa> {
  const dir = mkdtempSync(join(tmpdir(), "levyrail-tsa-"));
  ssl(dir, ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=levyrail-test",
    "-addext", `subjectAltName=DNS:${TSA_HOST}`, "-keyout", "tls.key", "-out", "tls.crt"]); // prettier-ignore
  ssl(dir, ["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", "ca.key"]);
  ssl(dir, ["req", "-new", "-x509", "-key", "ca.key", "-sha256", "-days", "2", "-subj", "/CN=Fake TSA root (no legal value)",
    "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign,cRLSign", "-out", "ca.crt"]); // prettier-ignore
  ssl(dir, ["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", "unit.key"]);
  ssl(dir, ["req", "-new", "-utf8", "-key", "unit.key", "-subj", unitSubject, "-out", "unit.csr"]);
  writeFileSync(join(dir, "unit.ext"), "basicConstraints = CA:FALSE\nkeyUsage = critical, digitalSignature\nextendedKeyUsage = critical, timeStamping\nsubjectKeyIdentifier = hash\n"); // prettier-ignore
  ssl(dir, ["x509", "-req", "-in", "unit.csr", "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-days", "2",
    "-sha256", "-extfile", "unit.ext", "-out", "unit.crt"]); // prettier-ignore
  writeFileSync(join(dir, "serial"), "01\n");
  writeFileSync(join(dir, "ts.cnf"), `[ tsa ]\ndefault_tsa = c\n[ c ]\ndir = .\nserial = ./serial\ncrypto_device = builtin
signer_cert = ./unit.crt\ncerts = ./ca.crt\nsigner_key = ./unit.key\nsigner_digest = sha256\ndefault_policy = ${FAKE_POLICY}
digests = sha256\naccuracy = secs:1\nordering = no\ntsa_name = no\ness_cert_id_chain = no\ness_cert_id_alg = sha256\n`); // prettier-ignore
  const cert = readFileSync(join(dir, "tls.crt"), "utf8");
  const key = readFileSync(join(dir, "tls.key"), "utf8");
  const trustPem = readFileSync(join(dir, "ca.crt"), "utf8");
  const unitKeyPem = readFileSync(join(dir, "unit.key"), "utf8");

  const fake = { recorded: new Uint8Array(), seen: [] } as unknown as FakeTsa & { recorded: Uint8Array }; // prettier-ignore
  const hanging = new Set<import("node:http").ServerResponse>();
  const server: Server = createServer({ cert, key }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const path = new URL(req.url ?? "/", "https://x").pathname;
      const body = Buffer.concat(chunks);
      fake.seen.push({ path, url: req.url ?? "/", headers: req.headers, body });
      const reply = (b: Uint8Array) =>
        res.writeHead(200, { "content-type": "application/timestamp-reply" }).end(Buffer.from(b));
      if (path === "/ts") {
        writeFileSync(join(dir, "q.tsq"), body);
        ssl(dir, ["ts", "-reply", "-config", "ts.cnf", "-section", "c", "-queryfile", "q.tsq", "-out", "r.tsr"]); // prettier-ignore
        reply(readFileSync(join(dir, "r.tsr")));
      } else if (path === "/recorded") reply(fake.recorded);
      else if (path === "/redirect") res.writeHead(302, { location: "/ts" }).end();
      else if (path === "/big") reply(new Uint8Array(64 * 1024 + 1));
      else if (path === "/hang") hanging.add(res);
      else res.writeHead(404).end();
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  return Object.assign(fake, {
    url: (path: string) => `https://${TSA_HOST}:${String(port)}${path}`,
    options: {
      devPrivateHosts: new Set([TSA_HOST]),
      env: { LEVYRAIL_ENV: "development" },
      ca: cert,
      lookup: () => Promise.resolve([{ address: "127.0.0.1", family: 4 }]),
    },
    trustPem,
    unitKeyPem,
    close: async () => {
      for (const r of hanging) r.destroy();
      server.closeAllConnections();
      server.close();
      await once(server, "close").catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    },
  });
}
