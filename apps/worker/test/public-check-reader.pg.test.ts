// What the real reader gives for each answer of a site, stored through the lane and the real database
// (ADR-038 §2.4). A local TLS server writes raw answers; only the address is changed on the way,
// since a check has a public name and no port. The same site is checked beside a second one.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Server, createServer } from "node:tls";
import { gzipSync } from "node:zlib";
import { readPublicPage } from "@levyrail/bounded-http";
import { createPublicCheck, newPublicVerificationId, publicCheckResult } from "@levyrail/db";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { H, verificationWorld } from "../../../packages/db/test/verification-fixtures.js";
import { publicCheckPass } from "../src/verify/public-check-pass.js";

const HOST = "page.levyrail-test.com";
const TEXT = "The library is open today";
const FILL = `<p>${"News of the town library. ".repeat(10)}</p>`;
const answer = (status: string, head: string[], body: string | Buffer = "") =>
  Buffer.concat([
    Buffer.from([`HTTP/1.1 ${status}`, `content-length: ${String(Buffer.byteLength(body))}`, ...head, "connection: close", "", ""].join("\r\n")), // prettier-ignore
    Buffer.from(body),
  ]);
const HTML = "content-type: text/html; charset=utf-8";
const ok = (body: string) => answer("200 OK", [HTML], body);
const to = (location: string) => answer("302 Found", [`location: ${location}`]);

const ANSWERS: Record<string, Buffer | null> = {
  "/found": ok(`<p>${TEXT}.</p>${FILL}`),
  "/other": ok(FILL),
  "/404": answer("404 Not Found", []),
  "/410": answer("410 Gone", []),
  ...Object.fromEntries(["503", "403", "204", "999", "600", "099", "000"].map((s) => [`/${s}`, answer(`${s} X`, [])])), // prettier-ignore
  "/r0": to("/r1"),
  "/r1": to("/r2"),
  "/r2": to("/r3"),
  "/r3": to("/r4"),
  "/r4": to("/r5"),
  "/three": to("/r2b"),
  "/r2b": to("/r3b"),
  "/r3b": to("/found"),
  "/away": to("https://other.example.org/"),
  "/picture": answer("200 OK", ["content-type: image/png"], "x"),
  "/letters": answer("200 OK", ["content-type: text/html; charset=x-none"], "x"),
  "/packed": answer("200 OK", [HTML, "content-encoding: gzip"], gzipSync(TEXT)),
  "/big": ok("x".repeat(60_000)),
  "/cut": Buffer.from(`HTTP/1.1 200 OK\r\n${HTML}\r\ncontent-length: 900\r\n\r\n<p>`),
  "/silent": null,
  "/script": ok("<div id=app></div>"),
  "/hidden": ok(`<p hidden>${TEXT}</p>${FILL}`),
};

describePg("each answer of a site, read and stored (real reader, real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: ReturnType<typeof verificationWorld>;
  let server: Server;
  let ca: string;
  beforeAll(async () => {
    pgx = await freshPostgres();
    w = verificationWorld(pgx, "public-reader");
    const dir = mkdtempSync(join(tmpdir(), "levyrail-check-"));
    const [key, crt] = [join(dir, "key.pem"), join(dir, "cert.pem")];
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=levyrail-test", "-addext", `subjectAltName=DNS:${HOST}`, "-keyout", key, "-out", crt], { stdio: "ignore" }); // prettier-ignore
    ca = readFileSync(crt, "utf8");
    server = createServer({ cert: ca, key: readFileSync(key, "utf8") }, (socket: Socket) => {
      socket.on("error", () => undefined);
      socket.once("data", (d: Buffer) => {
        const a = ANSWERS[/^GET (\S+) /.exec(d.toString())?.[1] ?? ""];
        if (a !== null) socket.end(a ?? answer("500 No such case", []));
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    rmSync(dir, { recursive: true, force: true });
  }, 60_000);
  afterAll(async () => {
    server.close();
    await pgx.close();
  });

  it.each([
    ["/found", "VERIFIED", null],
    ["/three", "VERIFIED", null],
    ["/other", "MISMATCH", "text"],
    ["/404", "NOT_FOUND", "page_not_found"],
    ["/410", "NOT_FOUND", "page_not_found"],
    ...["/503", "/403", "/204", "/999", "/600", "/099", "/000"].map((p) => [p, "UNVERIFIABLE", "http_status"] as const), // prettier-ignore
    ["/r0", "UNVERIFIABLE", "redirect_limit"],
    ["/away", "UNVERIFIABLE", "address_refused"],
    ["/picture", "UNVERIFIABLE", "content_type"],
    ["/letters", "UNVERIFIABLE", "charset"],
    ["/packed", "UNVERIFIABLE", "compressed"],
    ["/big", "UNVERIFIABLE", "too_large"],
    ["/cut", "UNVERIFIABLE", "transport"],
    ["/silent", "UNVERIFIABLE", "timeout"],
    ["/script", "UNVERIFIABLE", "page_needs_script"],
    ["/hidden", "UNVERIFIABLE", "not_in_page_text"],
    ["/inside", "UNVERIFIABLE", "blocked_address"],
  ] as const)("%s is %s %s", async (path, verdict, code) => {
    const m = { id: randomUUID(), publicId: newPublicVerificationId() };
    await createPublicCheck(pgx.app, { verificationId: m.id, publicId: m.publicId, url: `https://${HOST}${path}`, site: new URL(`https://${HOST}${path}`).hostname, contains: TEXT, expectedSha256: H, secretSha256: H }); // prettier-ignore
    const log: string[] = [];
    const { port } = server.address() as AddressInfo;
    const inside = path === "/inside";
    const pass = publicCheckPass({
      on: true,
      log: (l) => log.push(l),
      read: (address) =>
        readPublicPage(inside ? address : address.replace(HOST, `${HOST}:${String(port)}`), {
          ca,
          devPrivateHosts: new Set(inside ? [] : [HOST]),
          refusedHosts: new Set(),
          env: { LEVYRAIL_ENV: "development" },
          lookup: () => Promise.resolve([{ address: inside ? "10.0.0.1" : "127.0.0.1", family: 4 }]), // prettier-ignore
          timeoutMs: 700,
          maxBytes: 50_000,
        }),
    });
    expect(await pass(pgx.worker, () => false)).toBe(1);
    expect(log).toEqual([]);
    expect(await publicCheckResult(pgx.app, m.publicId, H)).toMatchObject({ state: "done", verdict, code }); // prettier-ignore
    const [stored] = await w.rows("verification_checks", m.id);
    expect(JSON.stringify(stored?.["evidence"])).not.toMatch(/levyrail-test|library|\/\w*\d/);
  });
});
