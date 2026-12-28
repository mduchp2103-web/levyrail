// The read of a public page a stranger names: which address is taken, and what the one read may do.
// A local TLS server writes raw answers; the hosts resolve through an injected lookup.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Server, createServer } from "node:tls";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  type PublicPageOptions,
  publicPageAddress,
  readPublicPage,
  refusedHostList,
  resolverLookup,
} from "../src/index.js";

const NONE: ReadonlySet<string> = new Set();
const refusal = (text: string, refusedHosts = NONE) => {
  const r = publicPageAddress(text, { refusedHosts });
  return "refused" in r ? r.refused : r.url.href;
};

describe("publicPageAddress", () => {
  it.each([
    ["https://example.com/", "https://example.com/"],
    ["https://example.com", "https://example.com/"],
    ["https://example.com:443/a", "https://example.com/a"],
    ["HTTPS://Example.COM/A%20b", "https://example.com/A%20b"],
    ["https://bücher.example.com/", "https://xn--bcher-kva.example.com/"],
  ])("takes %s", (text, href) => {
    expect(refusal(text)).toBe(href);
  });

  it.each([
    ["http://example.com/", "address_not_https"],
    ["ftp://example.com/", "address_not_https"],
    ["example.com", "address_not_https"],
    ["https:example.com", "address_not_https"],
    ["https:///example.com", "address_invalid"],
    ["https://", "address_invalid"],
    ["", "address_invalid"],
    ["https://exa mple.com/", "address_invalid"],
    ["https://example.com/a\nb", "address_invalid"],
    ["https://example.com\\@evil.example/", "address_invalid"],
    [`https://example.com/${"a".repeat(2048)}`, "address_invalid"],
    ["https://user@example.com/", "address_has_user"],
    ["https://user:pass@example.com/", "address_has_user"],
    ["https://@example.com/", "address_has_user"],
    ["https://example.com/?token=1", "address_has_query"],
    ["https://example.com/?", "address_has_query"],
    ["https://example.com/#a", "address_has_fragment"],
    ["https://example.com/#", "address_has_fragment"],
    ["https://example.com:8443/", "address_port"],
    ["https://example.com:80/", "address_port"],
    ["https://127.0.0.1/", "address_not_a_public_name"],
    ["https://8.8.8.8/", "address_not_a_public_name"],
    ["https://2130706433/", "address_not_a_public_name"],
    ["https://0x7f.1/", "address_not_a_public_name"],
    ["https://[::1]/", "address_not_a_public_name"],
    ["https://[::ffff:10.0.0.1]/", "address_not_a_public_name"],
    ["https://localhost/", "address_not_a_public_name"],
    ["https://intranet/", "address_not_a_public_name"],
    ["https://example.com./", "address_not_a_public_name"],
    ["https://a.localhost/", "address_not_a_public_name"],
    ["https://printer.local/", "address_not_a_public_name"],
    ["https://metadata.google.internal/", "address_not_a_public_name"],
    ["https://router.home.arpa/", "address_not_a_public_name"],
    ["https://nas.lan/", "address_not_a_public_name"],
    ["https://x.onion/", "address_not_a_public_name"],
    ["https://x.test/", "address_not_a_public_name"],
    ["https://x.corp/", "address_not_a_public_name"],
    ["https://x.home/", "address_not_a_public_name"],
    ["https://x.private/", "address_not_a_public_name"],
    ["https://x.intranet/", "address_not_a_public_name"],
    ["https://x.localdomain/", "address_not_a_public_name"],
    ["https://x.invalid/", "address_not_a_public_name"],
    ["https://x.example/", "address_not_a_public_name"],
    ["https://example.com/a b", "address_invalid"],
  ])("refuses %j: %s", (text, code) => {
    expect(refusal(text)).toBe(code);
  });

  it("refuses a host that asked us to stay away, its www. and everything under it", () => {
    const away = new Set(["example.com"]);
    for (const h of ["example.com", "www.example.com", "a.b.example.com"])
      expect(refusal(`https://${h}/`, away)).toBe("address_host_refused");
    expect(refusal("https://notexample.com/", away)).toBe("https://notexample.com/");
  });
  it("reads its list of refused hosts in any spelling, and stops on an entry that is no host", () => {
    expect([...refusedHostList(" Example.com, shop.example.org. ,bücher.example.net,")]).toEqual([
      "example.com",
      "shop.example.org",
      "xn--bcher-kva.example.net",
    ]);
    // An owner writes about the site, so its `www.` name stands for all of it.
    expect([...refusedHostList("www.example.com")]).toEqual(["example.com"]);
    expect([...refusedHostList("example.com,shop.example.com")]).toEqual(["example.com"]);
    expect(refusedHostList(undefined).size).toBe(0);
    expect(refusedHostList(" ").size).toBe(0);
    for (const bad of [
      "https://example.com",
      "example.com/a",
      "a b.com",
      "com",
      "*.example.com",
      "user@example.com",
      "example.com:443",
      "10.0.0.1",
      "example.com;other.com",
      "example.com!",
      "-.com",
      "a..b",
      "\uff0a.example.com",
      "www.com",
    ])
      // prettier-ignore
      expect(() => refusedHostList(bad), bad).toThrow("refused_host_invalid");
  });
});

const withoutCa = (o: PublicPageOptions) =>
  Object.fromEntries(Object.entries(o).filter(([k]) => k !== "ca")) as unknown as PublicPageOptions;
const HOST = "page.test";
const HTML = "Content-Type: text/html; charset=utf-8\r\n";
const whole = (body: string, headers = HTML) =>
  `HTTP/1.1 200 OK\r\n${headers}Content-Length: ${String(Buffer.byteLength(body))}\r\n\r\n${body}`;
const to = (location: string) =>
  `HTTP/1.1 302 Found\r\nLocation: ${location}\r\nContent-Length: 0\r\n\r\n`;

describe("readPublicPage", () => {
  let server: Server;
  let port: number;
  let answers: Record<string, string | Buffer>;
  let seen: string[];
  let names: Record<string, string[]>;
  let base: PublicPageOptions;

  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), "levyrail-page-"));
    const key = join(dir, "key.pem");
    const crt = join(dir, "cert.pem");
    // prettier-ignore
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=levyrail-test", "-addext", `subjectAltName=DNS:${HOST},DNS:www.${HOST},DNS:other.test`, "-keyout", key, "-out", crt], { stdio: "ignore" });
    const cert = readFileSync(crt, "utf8");
    server = createServer({ cert, key: readFileSync(key, "utf8") }, (socket: Socket) => {
      socket.on("error", () => undefined);
      socket.once("data", (d: Buffer) => {
        seen.push(d.toString());
        const host = /^host: ([^:\r]+)/im.exec(d.toString())?.[1] ?? "";
        const path = /^GET (\S+) /.exec(d.toString())?.[1] ?? "";
        const answer = answers[host + path] ?? answers[path];
        if (answer === undefined) return; // never answers
        socket.end(answer);
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    port = (server.address() as AddressInfo).port;
    rmSync(dir, { recursive: true, force: true });
    base = {
      refusedHosts: NONE,
      devPrivateHosts: new Set([HOST, `www.${HOST}`]),
      ca: cert,
      env: { LEVYRAIL_ENV: "development" },
      timeoutMs: 2_000,
      lookup: (h) =>
        Promise.resolve((names[h] ?? ["127.0.0.1"]).map((address) => ({ address, family: 4 }))),
    };
  });
  afterAll(() => {
    server.close();
  });
  beforeEach(() => {
    answers = {};
    seen = [];
    names = {};
  });
  const read = (path: string, more: Partial<PublicPageOptions> = {}) =>
    readPublicPage(`https://${HOST}:${String(port)}${path}`, { ...base, ...more });
  const code = (r: Awaited<ReturnType<typeof readPublicPage>>) =>
    r.kind === "unread" ? r.code : r.kind;

  it("reads a page once, says who it is, and sends no cookie, key or compression offer", async () => {
    answers["/a"] = whole("<p>Tere, maailm</p>");
    const r = await read("/a");
    expect(r).toMatchObject({
      kind: "page",
      status: 200,
      text: "<p>Tere, maailm</p>",
      type: "text/html",
      wholeBody: true,
      redirects: 0,
      bytes: 19,
      host: HOST,
    });
    expect(r.kind === "page" ? r.sha256 : "").toBe(
      createHash("sha256").update("<p>Tere, maailm</p>").digest("hex"),
    );
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatch(
      /^user-agent: LevyrailBot\/0\.1 \(\+https:\/\/levyrail\.com\/bot\)\r$/im,
    );
    expect(seen[0]).not.toMatch(/^(cookie|authorization|accept-encoding|referer):/im);
  });

  it("an address the rules refuse is never looked up or read", async () => {
    let asked = 0;
    const lookup = () => {
      asked += 1;
      return Promise.resolve([{ address: "127.0.0.1", family: 4 }]);
    };
    expect(code(await read("/a?x=1", { lookup }))).toBe("address_has_query");
    expect([asked, seen.length]).toEqual([0, 0]);
  });

  it("outside development the exceptions for a local host and port do not hold", async () => {
    answers["/a"] = whole("<p>x</p>");
    const rest = withoutCa(base);
    const r = await readPublicPage(`https://${HOST}:${String(port)}/a`, {
      ...rest,
      env: { LEVYRAIL_ENV: "production" },
    });
    expect([code(r), seen.length]).toEqual(["address_port", 0]);
  });

  it.each(["10.0.0.1", "169.254.169.254", "::ffff:10.0.0.1", "100.64.0.1"])(
    "a name with %s among its addresses is not connected to",
    async (address) => {
      names["public.example.com"] = ["93.184.216.34", address];
      const r = await readPublicPage("https://public.example.com/", base);
      expect([code(r), seen.length]).toEqual(["blocked_address", 0]);
    },
  );

  it("follows a redirect to the same name and to its www. twin, and counts them", async () => {
    answers["/a"] = to("/b");
    answers["/b"] = to(`https://www.${HOST}:${String(port)}/c`);
    answers[`www.${HOST}/c`] = whole("<p>x</p>");
    expect(await read("/a")).toMatchObject({
      kind: "page",
      redirects: 2,
      finalUrl: `https://www.${HOST}:${String(port)}/c`,
    });
  });

  it("follows one from the www. name to the plain one, and one that names a place in the page", async () => {
    answers[`www.${HOST}/a`] = to(`https://${HOST}:${String(port)}/b#top`);
    answers[`${HOST}/b`] = whole("<p>x</p>");
    const r = await readPublicPage(`https://www.${HOST}:${String(port)}/a`, base);
    expect(r).toMatchObject({ kind: "page", redirects: 1 });
    expect(seen[1]).toMatch(/^GET \/b HTTP/);
  });

  it.each([
    ["another name", "https://other.test/x", "blocked_host"],
    ["a name under it", `https://a.${HOST}/x`, "blocked_host"],
    ["plain http", `http://${HOST}/x`, "blocked_host"],
    ["an address as a number", "https://127.0.0.1/x", "blocked_host"],
    ["a user name", `https://u@${HOST}/x`, "blocked_host"],
    ["a query", "/x?token=1", "blocked_host"],
  ])("does not follow a redirect to %s", async (_n, location, expected) => {
    answers["/a"] = to(location);
    expect([code(await read("/a")), seen.length]).toEqual([expected, 1]);
  });

  it("outside the local exception a redirect to another port is not followed", async () => {
    answers["/a"] = to(`https://www.${HOST}:${String(port)}/x`);
    const r = await read("/a", { devPrivateHosts: new Set([HOST]) });
    expect([code(r), seen.length]).toEqual(["blocked_host", 1]);
  });

  it("the second host of a redirect is checked too: its private address is refused", async () => {
    answers["/a"] = to(`https://www.${HOST}:${String(port)}/x`);
    names[`www.${HOST}`] = ["169.254.169.254"];
    expect([code(await read("/a")), seen.length]).toEqual(["blocked_address", 1]);
  });

  it("stops at the fourth redirect", async () => {
    for (let i = 0; i < 6; i++) answers[`/${String(i)}`] = to(`/${String(i + 1)}`);
    expect([code(await read("/0")), seen.length]).toEqual(["redirect_limit", 4]);
  });

  it("has one deadline and one size cap, and never asks again", async () => {
    expect([code(await read("/silent", { timeoutMs: 200 })), seen.length]).toEqual(["timeout", 1]);
    answers["/big"] = whole("x".repeat(5_000));
    expect([code(await read("/big", { maxBytes: 4_999 })), seen.length]).toEqual(["too_large", 2]);
  });

  it.each([404, 410])("%i says the page is not there", async (status) => {
    answers["/a"] = `HTTP/1.1 ${String(status)} X\r\nContent-Length: 0\r\n\r\n`;
    expect(await read("/a")).toMatchObject({ kind: "not_found", status });
  });

  it.each([203, 204, 206, 304, 403, 429, 500, 503])("%i is no reading", async (status) => {
    answers["/a"] = `HTTP/1.1 ${String(status)} X\r\n${HTML}\r\n`;
    expect(await read("/a")).toMatchObject({ kind: "unread", code: "http_status", status });
  });

  it("a compressed answer is not read, however the header is written", async () => {
    const zipped = (headers: string) =>
      Buffer.concat([
        Buffer.from(`HTTP/1.1 200 OK\r\n${HTML}${headers}\r\n`),
        gzipSync("<p>x</p>"),
      ]);
    for (const h of [
      "Content-Encoding: gzip\r\n",
      "Content-Encoding: identity\r\nContent-Encoding: gzip\r\n",
      "Content-Encoding: identity, br\r\n",
      "Content-Encoding: BR\r\n",
    ]) {
      answers["/z"] = zipped(h);
      expect(code(await read("/z")), h).toBe("compressed");
    }
    answers["/t"] =
      `HTTP/1.1 200 OK\r\n${HTML}Transfer-Encoding: gzip, chunked\r\n\r\n4\r\n<p>x\r\n0\r\n\r\n`;
    expect(code(await read("/t"))).toBe("compressed");
    answers["/i"] = whole("<p>x</p>", `${HTML}Content-Encoding: identity\r\n`);
    expect(code(await read("/i"))).toBe("page");
  });

  it("reads HTML and plain text only", async () => {
    for (const [type, expected] of [
      ["Content-Type: application/pdf\r\n", "content_type"],
      ["Content-Type: application/json\r\n", "content_type"],
      ["Content-Type: application/xhtml+xml\r\n", "content_type"],
      ["", "content_type"],
      ["Content-Type: text/html\r\nContent-Type: text/plain\r\n", "content_type"],
      ["Content-Type: TEXT/HTML;Charset=UTF-8\r\n", "page"],
      ["Content-Type: text/plain\r\n", "page"],
    ] as const) {
      answers["/t"] = whole("x", type);
      expect(code(await read("/t")), type).toBe(expected);
    }
  });

  it("decodes by the mark at the start, then the header, then the page's own word, then UTF-8", async () => {
    const bytes = (type: string, body: Buffer) =>
      Buffer.concat([
        Buffer.from(`HTTP/1.1 200 OK\r\nContent-Type: ${type}\r\nContent-Length: ${String(body.length)}\r\n\r\n`), // prettier-ignore
        body,
      ]);
    const latin = Buffer.from("<p>caf\xe9</p>", "latin1");
    const meta = (m: string) => Buffer.concat([Buffer.from(m), latin]);
    for (const [name, answer, expected] of [
      ["header", bytes("text/html; charset=iso-8859-1", latin), "café"],
      ["quoted", bytes('text/html; charset="windows-1252"', latin), "café"],
      ["meta", bytes("text/html", meta('<meta charset="iso-8859-1">')), "café"],
      ["old meta", bytes("text/html", meta('<meta http-equiv="Content-Type" content="text/html; charset=iso-8859-1">')), "café"], // prettier-ignore
      ["mark", bytes("text/html; charset=iso-8859-1", Buffer.from("\ufeff<p>café</p>")), "café"],
      ["none", bytes("text/html", Buffer.from("<p>café</p>")), "café"],
      ["not UTF-8", bytes("text/html", latin), null],
      [
        "a comment is no word",
        bytes("text/html", meta("<!-- <meta charset=iso-8859-1> -->")),
        null,
      ],
      // A page cannot name UTF-16 in its own first letters: a browser reads UTF-8 then.
      ["meta UTF-16", bytes("text/html", Buffer.from("<meta charset=utf-16><p>café</p>")), "café"],
      // The page's word and its letters disagree: both could be meant.
      ["meta against UTF-8", bytes("text/html", Buffer.from("<meta charset=iso-8859-1><p>café</p>")), null], // prettier-ignore
      ["meta in a script", bytes("text/html", Buffer.from('<script>"<meta charset=iso-8859-1>"</script><p>café</p>')), null], // prettier-ignore
      ["meta too late", bytes("text/html", meta(`${"<!---->".repeat(150)}<meta charset=iso-8859-1>`)), null], // prettier-ignore
      ["meta in plain text", bytes("text/plain", meta("<meta charset=iso-8859-1>")), null],
      ["UTF-16 mark, little end first", bytes("text/html", Buffer.from("\ufeff<p>café</p>", "utf16le")), "café"], // prettier-ignore
      ["UTF-16 mark, big end first", bytes("text/html", Buffer.from("\ufeff<p>café</p>", "utf16le").swap16()), "café"], // prettier-ignore
      ["meta on plain letters", bytes("text/html", Buffer.from("<meta charset=iso-8859-1><p>tea</p>")), "tea"], // prettier-ignore
      ["after another word", bytes("text/html; version=1;  Charset = ISO-8859-1", latin), "café"],
      ["unknown", bytes("text/html; charset=klingon", latin), null],
    ] as const) {
      answers["/c"] = answer;
      const r = await read("/c");
      if (expected === null) expect(code(r), name).toBe("charset");
      else expect(r.kind === "page" ? r.text : r, name).toContain(expected);
    }
  });

  it("says in which character set it read the page", async () => {
    for (const [type, said] of [
      ["text/html; charset=windows-1250", "windows-1250"],
      ["text/html", "utf-8"],
    ] as const) {
      answers["/s"] = whole("<p>tea</p>", `Content-Type: ${type}\r\n`);
      expect(await read("/s")).toMatchObject({ kind: "page", characterSet: said });
    }
  });

  it("knows when the end of a page is not known", async () => {
    answers["/cut"] = `HTTP/1.1 200 OK\r\n${HTML}\r\n<p>half`;
    expect(await read("/cut")).toMatchObject({ kind: "page", wholeBody: false });
    answers["/short"] = `HTTP/1.1 200 OK\r\n${HTML}Content-Length: 90\r\n\r\n<p>half`;
    expect(code(await read("/short"))).toBe("transport");
    answers["/chunks"] =
      `HTTP/1.1 200 OK\r\n${HTML}Transfer-Encoding: chunked\r\n\r\n4\r\n<p>x\r\n0\r\n\r\n`;
    expect(await read("/chunks")).toMatchObject({ kind: "page", wholeBody: true });
  });

  it("says when the development exception was used, whatever came of the read", async () => {
    answers["/a"] = whole("<p>x</p>");
    answers["/404"] = "HTTP/1.1 404 X\r\nContent-Length: 0\r\n\r\n";
    answers["/500"] = "HTTP/1.1 500 X\r\nContent-Length: 0\r\n\r\n";
    for (const path of ["/a", "/404", "/500"])
      expect(await read(path), path).toMatchObject({ addressClass: "dev_allowed" });
    // Before an address passed there is no class to state.
    expect(await read("/a?x")).toMatchObject({ addressClass: null });
    names["public.example.com"] = ["10.0.0.1"];
    const refusedRead = await readPublicPage("https://public.example.com/", base);
    expect(refusedRead).toMatchObject({ code: "blocked_address", addressClass: null });
  });

  it("a failed certificate is no reading", async () => {
    answers["/a"] = whole("<p>x</p>");
    const rest = withoutCa(base);
    expect(code(await readPublicPage(`https://${HOST}:${String(port)}/a`, rest))).toBe("transport");
  });
});

describe("resolverLookup: a name server that never answers", () => {
  it("is given up on, and holds none of the threads other lookups need", async () => {
    const silent = createSocket("udp4").bind(0, "127.0.0.1");
    await once(silent, "listening");
    const server = `127.0.0.1:${String(silent.address().port)}`;
    let asked = 0;
    silent.on("message", () => (asked += 1));
    try {
      const started = Date.now();
      const slow = Array.from({ length: 8 }, () =>
        readPublicPage("https://slow.example.com/", {
          refusedHosts: NONE,
          devPrivateHosts: NONE,
          timeoutMs: 400,
          dnsServers: [server],
        }),
      );
      // The system's lookup shares four threads; it must still answer while eight reads wait.
      const { lookup } = await import("node:dns/promises");
      await lookup("localhost");
      expect(Date.now() - started).toBeLessThan(300);
      for (const r of await Promise.all(slow))
        expect(r).toMatchObject({ kind: "unread", code: "timeout" });
      expect(asked).toBeGreaterThan(0);
      const after = asked;
      await new Promise((r) => setTimeout(r, 3_000));
      expect(asked).toBe(after); // cancelled: no question is asked after the end
    } finally {
      silent.close();
    }
  });

  it("answers both families, and fails when there is no address", async () => {
    const server = createSocket("udp4").bind(0, "127.0.0.1");
    await once(server, "listening");
    // A: 192.0.2.7 for one.example; AAAA: 2001:db8::7 for six.example; nothing else.
    server.on("message", (q: Buffer, from) => {
      const type = q.readUInt16BE(q.indexOf(0, 12) + 1);
      const end = q.indexOf(0, 12) + 5;
      const hit = type === 1 ? q.includes("one") : type === 28 && q.includes("six");
      const head = Buffer.from(q.subarray(0, 12));
      head.writeUInt16BE(0x8180, 2);
      head.writeUInt16BE(hit ? 1 : 0, 6);
      head.writeUInt16BE(0, 8);
      head.writeUInt16BE(0, 10);
      const data = type === 1 ? [0, 4, 192, 0, 2, 7] : [0, 16, 0x20, 1, 0xd, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 7]; // prettier-ignore
      const answer = Buffer.from(hit ? [0xc0, 12, 0, type, 0, 1, 0, 0, 0, 9, ...data] : []);
      server.send(Buffer.concat([head, q.subarray(12, end), answer]), from.port, from.address);
    });
    const dns = resolverLookup([`127.0.0.1:${String(server.address().port)}`]);
    try {
      expect(await dns.lookup("one.example")).toEqual([{ address: "192.0.2.7", family: 4 }]);
      expect(await dns.lookup("six.example")).toEqual([{ address: "2001:db8::7", family: 6 }]);
      await expect(dns.lookup("two.example")).rejects.toThrow();
    } finally {
      dns.cancel();
      server.close();
    }
  });
});
