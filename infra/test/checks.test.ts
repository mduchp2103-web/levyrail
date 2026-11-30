// ADR-003 checks 4 and 5 as scripts (deploy spec §8): `infra/checks/outbound.ts` and
// `infra/checks/log-scan.sh`. No database, no tenant data (N/A: they read an environment and a log
// file). A real HTTPS server with a self-signed certificate stands in for a host the default trust
// store does not know; the success path of a real handshake needs the internet and is run on
// staging, so here it uses an injected `fetch`.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import { type AddressInfo, createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  checkOutbound,
  outboundEnvProblems,
  outboundMain,
  trustStoreProblems,
} from "../checks/outbound.js";

const haveOpensslOutside = () => spawnSync("openssl", ["version"]).status === 0;

const logScan = resolve(import.meta.dirname, "../checks/log-scan.sh");
const dir = mkdtempSync(join(tmpdir(), "levyrail-checks-"));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});
const scan = (log: string, ...canaries: string[]) => {
  const file = join(dir, `log-${String(Math.random()).slice(2)}.txt`);
  writeFileSync(file, log);
  const r = spawnSync("bash", [logScan, file, ...canaries], { encoding: "utf8" });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
};

describe("log-scan.sh (check 5: no customer content, no secret in the log)", () => {
  const CANARY = "CANARY-7f3a91c2-draft-title";

  it("passes a log that has neither the canary nor a secret", () => {
    const r = scan(
      [
        "2026-12-18T10:00:00Z info action created id=a1",
        "2026-12-18T10:00:01Z info connecting postgres://db.internal:5432/levyrail",
        "2026-12-18T10:00:02Z info Authorization header present: false",
      ].join("\n"),
      CANARY,
    );
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/log-scan: ok/);
  });

  it("fails on the canary and names line numbers only, never the line", () => {
    const r = scan(`ok\nbefore ${CANARY} after SECRET-NEIGHBOUR\nok\n${CANARY}\n`, CANARY);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/canary #1.*2 line\(s\): 2,4/);
    expect(r.out).not.toContain(CANARY);
    expect(r.out).not.toContain("SECRET-NEIGHBOUR");
  });

  it("checks every canary given and reports the one that leaked", () => {
    const r = scan(
      "clean line\nleaked SECOND-CANARY-VALUE here\n",
      "FIRST-CANARY-VALUE",
      "SECOND-CANARY-VALUE",
    );
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/canary #2/);
    expect(r.out).not.toMatch(/canary #1/);
  });

  it("takes a canary that starts with a dash as a string, not an option", () => {
    expect(scan("see -ABCDEF12-xyz here\n", "-ABCDEF12-xyz").code).toBe(1);
    expect(scan("see nothing here\n", "-ABCDEF12-xyz").code).toBe(0);
  });

  it("matches a canary whatever its case: a WordPress slug lowercases the title (review)", () => {
    const r = scan("GET /2026/12/canary-7f3a91c2-draft/ 200\n", "CANARY-7F3A91C2-DRAFT");
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/canary #1/);
  });

  it("refuses a canary with a character a logger would escape or a regex would read (review)", () => {
    for (const c of [
      "has.dot-1234",
      'has"quote1234',
      "has space 1234",
      "back\\slash1234",
      "naïve-canary-1",
    ])
      expect([c, scan("x\n", c).code]).toEqual([c, 2]);
  });

  it("does not report plain prose about bearer credentials as a token (review)", () => {
    expect(
      scan("rejected: missing bearer credentials for the request\n", "CANARY-7f3a91c2").code,
    ).toBe(0);
  });

  it("catches the credentials Levyrail itself issues: API key, session cookie, sign-in link, execution token (C6 on #410)", () => {
    const b64 = (n: number, seed: string) => seed.repeat(n).slice(0, n); // base64url characters only
    const shapes: [string, string][] = [
      ["a Levyrail API key", `GET /v1/actions key=lr_live_ab12cd34_${b64(43, "Zq8-_")}`],
      [
        "a Levyrail session or CSRF cookie",
        `cookie: __Host-levyrail_session=${"0".repeat(8)}-0000.${b64(30, "Ab9")}.${b64(20, "Cd1")}`,
      ],
      ["a sign-in link", `link https://app.example.com/auth/callback#token=${b64(43, "Xy7_-")}`],
      // the same link written as a percent-encoded query parameter (C6, N1 on #410)
      [
        "a sign-in link",
        `GET /r?next=https%3A%2F%2Fapp.example.com%2Fauth%2Fcallback%23token%3D${b64(43, "Xy7_-")}`,
      ],
      [
        "an execution token",
        `Authorization: lrx1.k1.${b64(16, "Tt3")}.1796000000.${b64(20, "Mm5")}`,
      ],
    ];
    for (const [what, line] of shapes) {
      const r = scan(`ok\n${line}\nok\n`, "CANARY-7f3a91c2");
      expect([what, r.code]).toEqual([what, 1]);
      expect(r.out).toContain(`(${what})`);
      expect(r.out).toMatch(/line\(s\): 2/);
      // the output names the line number and the shape, never the secret
      expect(r.out).not.toContain(line.slice(-30));
    }
    // the public part of a key (shown in the dashboard and in logs on purpose) is not a secret
    expect(scan("key lr_live_ab12cd34 used by agent a1\n", "CANARY-7f3a91c2").code).toBe(0);
    expect(scan("cookie name __Host-levyrail_session is set\n", "CANARY-7f3a91c2").code).toBe(0);
  });

  it("an unreadable or failing read is an error (exit 2), never ok (review)", () => {
    // grep itself fails (I/O error): a stand-in `grep` that exits 2 comes first on PATH.
    const bin = mkdtempSync(join(tmpdir(), "levyrail-fakegrep-"));
    writeFileSync(join(bin, "grep"), "#!/bin/sh\necho 'grep: read error' >&2\nexit 2\n", {
      mode: 0o755,
    });
    const file = join(dir, "readerr.txt");
    writeFileSync(file, "x\n");
    const r = spawnSync("bash", [logScan, file, "CANARY-7f3a91c2"], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` },
    });
    rmSync(bin, { recursive: true, force: true });
    expect(r.status).toBe(2);
    expect(`${r.stdout}${r.stderr}`).not.toMatch(/log-scan: ok/);
    // and a file without the read bit (not as root, which reads everything)
    if (process.getuid?.() !== 0) {
      const closed = join(dir, "closed.txt");
      writeFileSync(closed, "x\n", { mode: 0o000 });
      expect(spawnSync("bash", [logScan, closed, "CANARY-7f3a91c2"]).status).toBe(2);
    }
  });

  const secrets: [string, string][] = [
    [
      "a database URL with a password",
      "connect postgres://levyrail_runtime:hunter2hunter2@db:5432/x",
    ],
    ["a private key", "-----BEGIN RSA PRIVATE KEY-----"],
    ["an Anthropic key", "key sk-ant-api03-AbCdEfGhIjKlMnOpQrStUv"],
    ["a bearer token", 'headers {"Authorization": "Bearer eyJhbGciOiJIUzI1NiJ9.abc"}'],
    ["a SCRAM verifier", "alter role x password 'SCRAM-SHA-256$4096:abcdef$stored:server'"],
    ["a WordPress application password", "wp_app_password=abcd EFGH ijkl MNOP qrst UVWX"],
    ["a JSON application password", '{"application_password":"abcd EFGH ijkl MNOP qrst UVWX"}'],
    ["a bare application password", "retrying with abcd EFGH ijkl MNOP qrst UVWX now"],
    [
      "a Basic authorization header",
      '{"headers":{"authorization":"Basic YWRtaW46c2VjcmV0cGFzcw=="}}',
    ],
  ];
  it.each(secrets)("fails on %s even with no canary leaking", (_name, line) => {
    const r = scan(`fine\n${line}\nfine\n`, CANARY);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/secret-like text on line\(s\): 2/);
    expect(r.out).not.toContain("hunter2");
    expect(r.out).not.toContain("AbCdEf");
  });

  it("refuses a short canary, a missing file and no canary at all (exit 2)", () => {
    expect(scan("x\n", "short").code).toBe(2);
    expect(scan("x\n").code).toBe(2);
    expect(spawnSync("bash", [logScan, join(dir, "missing.txt"), CANARY]).status).toBe(2);
  });
});

describe("outbound.ts (check 4: default certificate verification from the worker)", () => {
  it("refuses a CA override or switched-off verification, naming the variable only", () => {
    expect(outboundEnvProblems({})).toEqual([]);
    expect(outboundEnvProblems({ NODE_EXTRA_CA_CERTS: "/tmp/dev-ca.pem" })).toEqual([
      "NODE_EXTRA_CA_CERTS is set: the check must use the default trust store",
    ]);
    expect(outboundEnvProblems({ NODE_TLS_REJECT_UNAUTHORIZED: "0" })).toEqual([
      "NODE_TLS_REJECT_UNAUTHORIZED=0 switches certificate verification off",
    ]);
    expect(outboundEnvProblems({ NODE_TLS_REJECT_UNAUTHORIZED: "1" })).toEqual([]);
    expect(
      outboundEnvProblems({ NODE_EXTRA_CA_CERTS: "", NODE_TLS_REJECT_UNAUTHORIZED: "0" }),
    ).toHaveLength(2);
  });

  it("refuses the other ways to swap the trust store: OpenSSL or system CAs, an SSL_CERT file (review)", () => {
    for (const env of [
      { NODE_OPTIONS: "--use-openssl-ca" },
      { NODE_OPTIONS: "--max-old-space-size=100 --use-system-ca" },
      { SSL_CERT_FILE: "/tmp/own-ca.pem" },
      { SSL_CERT_DIR: "/tmp/own-cas" },
    ])
      expect([JSON.stringify(env), outboundEnvProblems(env).length]).toEqual([
        JSON.stringify(env),
        1,
      ]);
    expect(outboundEnvProblems({}, ["--use-openssl-ca"])).toHaveLength(1);
    expect(outboundEnvProblems({ NODE_OPTIONS: "--max-old-space-size=100" }, [])).toEqual([]);
  });

  it("refuses when the process trusts other authorities than the bundled ones, whatever the way (review)", () => {
    const tls = (def: string[], bundled: string[]) => ({
      getCACertificates: (type: string) => (type === "default" ? def : bundled),
    });
    expect(trustStoreProblems(tls(["a", "b"], ["a", "b"]))).toEqual([]);
    expect(trustStoreProblems(tls(["a", "b", "own"], ["a", "b"]))).toEqual([
      "the process trusts a different set of certificate authorities than the bundled one",
    ]);
    expect(trustStoreProblems({})).toEqual([]); // an older Node: the variables above are all there is
  });

  it("a real process started with --use-openssl-ca and its own CA does not pass against that CA's server (review)", async (ctx) => {
    if (!haveOpensslOutside()) return ctx.skip();
    const key = join(dir, "own-key.pem");
    const cert = join(dir, "own-cert.pem");
    spawnSync("openssl", [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      key,
      "-out",
      cert,
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=DNS:localhost,IP:127.0.0.1",
    ]);
    const server = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (_q, res) => {
      res.writeHead(401).end();
    });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    const url = `https://127.0.0.1:${String((server.address() as AddressInfo).port)}/`;
    try {
      const r = spawnSync(
        process.execPath,
        [
          "--use-openssl-ca",
          "--import",
          "tsx",
          resolve(import.meta.dirname, "../checks/outbound.ts"),
          url,
        ],
        {
          encoding: "utf8",
          cwd: resolve(import.meta.dirname, ".."),
          // A clean environment: a machine may set NODE_EXTRA_CA_CERTS itself, which would refuse for another reason.
          env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "/", SSL_CERT_FILE: cert },
        },
      );
      expect(r.status).toBe(1);
      expect(`${r.stdout}${r.stderr}`).toMatch(
        /REFUSED environment: .*(use-openssl-ca|SSL_CERT_FILE|different set)/,
      );
      expect(`${r.stdout}${r.stderr}`).not.toMatch(/verified/);
    } finally {
      await new Promise<void>((ok) => {
        server.close(() => {
          ok();
        });
      });
    }
  });

  it("accepts any answer once the handshake worked (401, 404 and 500 are still a verified host)", async () => {
    for (const status of [200, 301, 401, 404, 500]) {
      const r = await checkOutbound(["https://blog.example.test/wp-json/"], {
        fetch: () => Promise.resolve(new Response(null, { status })),
      });
      expect(r).toEqual([
        {
          origin: "https://blog.example.test",
          ok: true,
          detail: `verified (HTTP ${String(status)})`,
        },
      ]);
    }
  });

  it("asks with HEAD, never follows a redirect, and gives up after a timeout", async () => {
    let seen: RequestInit | undefined;
    await checkOutbound(["https://blog.example.test/wp-json/"], {
      fetch: (_url, init) => {
        seen = init;
        return Promise.resolve(new Response(null, { status: 302 }));
      },
    });
    expect(seen?.method).toBe("HEAD");
    expect(seen?.redirect).toBe("manual");
    expect(seen?.signal).toBeInstanceOf(AbortSignal);
  });

  it("a host that accepts the connection and never answers ends in a failure after the timeout, also after a garbage collection (C6 on #410)", async () => {
    // a plain TCP server: it accepts the connection and never speaks, so the TLS handshake stalls
    const sockets = new Set<import("node:net").Socket>();
    const server = createTcpServer((socket) => {
      sockets.add(socket);
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    try {
      const port = (server.address() as AddressInfo).port;
      const started = Date.now();
      const pending = checkOutbound([`https://127.0.0.1:${String(port)}/`], { timeoutMs: 400 });
      // collect garbage while the request is stalled (only when node runs with --expose-gc)
      const collector = (globalThis as { gc?: () => void }).gc;
      for (let i = 0; i < 5; i++) {
        collector?.();
        await new Promise((r) => setTimeout(r, 50));
      }
      const [result] = await pending;
      expect(result?.ok).toBe(false);
      // the cause is named: a timeout, not "unknown" (C6, F1 on #410)
      expect(result?.detail).toBe("timed out");
      expect(Date.now() - started).toBeLessThan(5000);
      expect(result?.detail).not.toContain("127.0.0.1"); // a code or a fixed text, no address
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise((r) => server.close(r));
    }
  });

  it("fails a host whose certificate is not trusted, and says the code, not the message", async () => {
    const tls = Object.assign(
      new TypeError("fetch failed https://x.example.test/secret-path?token=abc"),
      {
        cause: { code: "CERT_HAS_EXPIRED", message: "certificate has expired" },
      },
    );
    const r = await checkOutbound(["https://x.example.test/secret-path"], {
      fetch: () => Promise.reject(tls),
    });
    expect(r[0]?.ok).toBe(false);
    expect(r[0]?.detail).toBe("certificate not trusted (CERT_HAS_EXPIRED)");
    expect(JSON.stringify(r)).not.toMatch(/secret-path|token=abc/);
  });

  it("fails a connection error, a timeout and an unknown failure with a fixed text", async () => {
    const fail = (e: Error) =>
      checkOutbound(["https://h.example.test"], { fetch: () => Promise.reject(e) });
    expect(
      (
        await fail(Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } }))
      )[0]?.detail,
    ).toBe("connection failed (ENOTFOUND)");
    expect((await fail(Object.assign(new Error("x"), { name: "TimeoutError" })))[0]?.detail).toBe(
      "timed out",
    );
    expect((await fail(new Error("boom")))[0]).toEqual({
      origin: "https://h.example.test",
      ok: false,
      detail: "failed (unknown)",
    });
  });

  it("refuses a URL that is not https, has credentials, or carries a query (a place for a secret)", async () => {
    const urls = [
      "http://blog.example.test",
      "https://user:pw@blog.example.test",
      "https://blog.example.test/?token=abc",
      "not a url",
      "ftp://x.example.test",
    ];
    const r = await checkOutbound(urls, {
      fetch: () => Promise.reject(new Error("must not be called")),
    });
    expect(r.every((x) => !x.ok)).toBe(true);
    expect(r.map((x) => x.detail)).toEqual(
      Array<string>(5).fill("refused: not a plain https address"),
    );
    expect(JSON.stringify(r)).not.toMatch(/pw@|token=abc/);
  });

  describe("a real HTTPS server with a self-signed certificate", () => {
    let url = "";
    let stop: () => Promise<void> = () => Promise.resolve();
    let haveOpenssl = true;
    beforeAll(async () => {
      const key = join(dir, "key.pem");
      const cert = join(dir, "cert.pem");
      const gen = spawnSync(
        "openssl",
        [
          "req",
          "-x509",
          "-newkey",
          "rsa:2048",
          "-nodes",
          "-keyout",
          key,
          "-out",
          cert,
          "-days",
          "1",
          "-subj",
          "/CN=localhost",
          "-addext",
          "subjectAltName=DNS:localhost,IP:127.0.0.1",
        ],
        { encoding: "utf8" },
      );
      if (gen.status !== 0) {
        if (process.env.CI !== undefined)
          throw new Error("openssl is needed for the real-TLS test and may not be skipped in CI");
        haveOpenssl = false;
        return;
      }
      const server = createServer(
        { key: readFileSync(key), cert: readFileSync(cert) },
        (_q, res) => {
          res.writeHead(200).end("ok");
        },
      );
      await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
      url = `https://127.0.0.1:${String((server.address() as AddressInfo).port)}/`;
      stop = () =>
        new Promise<void>((ok) => {
          server.close(() => {
            ok();
          });
        });
    });
    afterAll(async () => {
      await stop();
    });

    it("is refused by default verification (no override is accepted)", async (ctx) => {
      if (!haveOpenssl) return ctx.skip();
      const r = await checkOutbound([url]);
      expect(r).toHaveLength(1);
      expect(r[0]?.ok).toBe(false);
      expect(r[0]?.detail).toMatch(
        /^certificate not trusted \((DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE)\)$/,
      );
    });

    it("the command exits 1 for it, and 1 before any request when the environment is wrong", async (ctx) => {
      if (!haveOpenssl) return ctx.skip();
      const bad = await outboundMain([url], {}, { trust: () => [] });
      expect(bad.code).toBe(1);
      expect(bad.lines.join("\n")).toMatch(/FAIL .*certificate not trusted/);
      const env = await outboundMain(
        [url],
        { NODE_TLS_REJECT_UNAUTHORIZED: "0" },
        { trust: () => [] },
      );
      expect(env.code).toBe(1);
      expect(env.lines.join("\n")).toMatch(/NODE_TLS_REJECT_UNAUTHORIZED=0/);
      expect(env.lines.join("\n")).not.toMatch(/FAIL/); // no request was made
    });
  });

  it("the command refuses to run with no address, and takes addresses from the environment", async () => {
    expect((await outboundMain([], {})).code).toBe(2);
    const r = await outboundMain(
      [],
      { LEVYRAIL_CHECK_OUTBOUND_URLS: "https://a.example.test, https://b.example.test" },
      {
        fetch: () => Promise.resolve(new Response(null, { status: 200 })),
        trust: () => [],
      },
    );
    expect(r.code).toBe(0);
    expect(r.lines.filter((l) => l.startsWith("ok "))).toHaveLength(2);
  });

  it("the command refuses, before any request, when the process trusts other authorities (review)", async () => {
    const r = await outboundMain(
      ["https://a.example.test"],
      {},
      {
        trust: () => [
          "the process trusts a different set of certificate authorities than the bundled one",
        ],
        fetch: () => Promise.reject(new Error("must not be called")),
      },
    );
    expect(r.code).toBe(1);
    expect(r.lines.join("\n")).toMatch(/REFUSED environment: the process trusts a different set/);
    expect(r.lines.join("\n")).not.toMatch(/FAIL/);
  });

  it("the command also refuses an environment of development (NODE_EXTRA_CA_CERTS outside development)", async () => {
    const r = await outboundMain(
      ["https://a.example.test"],
      {
        LEVYRAIL_ENV: "staging",
        NODE_EXTRA_CA_CERTS: "/x.pem",
      },
      { trust: () => [] },
    );
    expect(r.code).toBe(1);
    expect(r.lines.join("\n")).toMatch(/NODE_EXTRA_CA_CERTS/);
  });
});
