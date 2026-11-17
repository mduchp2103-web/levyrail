import { readFile, stat } from "node:fs/promises";
import { mkdtempSync, readFileSync } from "node:fs";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type Clock,
  DomainRateLimiter,
  type FetchAttempt,
  FetchError,
  FsSnapshotStore,
  type SnapshotMeta,
  type Source,
  USER_AGENT,
  computeHealth,
  detectChange,
  feedToText,
  fetchSource,
  fetchSources,
  formatFetchRuns,
  formatHealth,
  htmlToText,
  pdfToText,
  sha256,
  sourceHealth,
} from "../src/index.js";

// No real network: everything is served by a local HTTP server. Content is fictional.
const doc = (name: string) =>
  readFileSync(fileURLToPath(new URL(`./fixtures/docs/${name}`, import.meta.url)));

/** Virtual time: sleeping advances the clock instantly. */
class FakeClock implements Clock {
  t = Date.parse("2026-11-17T00:00:00Z");
  sleeps: number[] = [];
  now(): number {
    return this.t;
  }
  sleep(ms: number): Promise<void> {
    this.sleeps.push(ms);
    this.t += ms;
    return Promise.resolve();
  }
}

let server: Server;
let port = 0;
const hits = new Map<string, number>();
const agents: string[] = [];
let pageBody = "<main><p>Version one of the fictional page.</p></main>";

beforeAll(async () => {
  server = createServer((req, res) => {
    const path = req.url ?? "/";
    hits.set(path, (hits.get(path) ?? 0) + 1);
    agents.push(req.headers["user-agent"] ?? "");
    const n = hits.get(path) ?? 0;
    if (path === "/page") res.writeHead(200, { "content-type": "text/html" }).end(pageBody);
    else if (path === "/redirect") res.writeHead(302, { location: "/page" }).end();
    else if (path === "/flaky") {
      if (n <= 2) res.writeHead(503).end("busy");
      else res.writeHead(200, { "content-type": "text/plain" }).end("finally");
    } else if (path === "/down") res.writeHead(500).end("down");
    else if (path === "/js-only")
      res
        .writeHead(200, { "content-type": "text/html" })
        .end("<html><body><script>app()</script></body></html>");
    else if (path === "/challenge") res.writeHead(202, { "content-type": "text/html" }).end("");
    else res.writeHead(404).end("missing");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(() => {
  server.close();
});

const url = (path: string, host = "127.0.0.1") => `http://${host}:${String(port)}${path}`;
const source = (id: string, path: string, format: Source["format"] = "html"): Source => ({
  id,
  jurisdiction: "XX",
  tier: 2,
  kind: "guidance",
  title: id,
  url: url(path),
  language: "en",
  format,
  frequency: "daily",
});
const tmpStore = () => new FsSnapshotStore(mkdtempSync(join(tmpdir(), "knowledge-")));

describe("fetchSource", () => {
  it("downloads with the Levyrail user agent and follows redirects", async () => {
    const res = await fetchSource({ url: url("/redirect") }, { clock: new FakeClock() });
    expect(res.status).toBe(200);
    expect(res.finalUrl).toBe(url("/page"));
    expect(res.contentType).toBe("text/html");
    expect(agents).toContain(USER_AGENT);
  });

  it("retries on server errors with growing backoff and then succeeds", async () => {
    const clock = new FakeClock();
    // Rate limiting off here, so the only sleeps are the backoff ones.
    const limiter = new DomainRateLimiter(clock, 0);
    const res = await fetchSource({ url: url("/flaky") }, { clock, limiter });
    expect(res.body.toString()).toBe("finally");
    expect(hits.get("/flaky")).toBe(3);
    expect(clock.sleeps).toEqual([1000, 2000]);
  });

  it("gives up after 3 retries, and does not retry a 404 or a bot challenge", async () => {
    await expect(fetchSource({ url: url("/down") }, { clock: new FakeClock() })).rejects.toThrow(
      /HTTP 500/,
    );
    expect(hits.get("/down")).toBe(4);
    await expect(
      fetchSource({ url: url("/nope") }, { clock: new FakeClock() }),
    ).rejects.toBeInstanceOf(FetchError);
    expect(hits.get("/nope")).toBe(1);
    await expect(
      fetchSource({ url: url("/challenge") }, { clock: new FakeClock() }),
    ).rejects.toThrow(/HTTP 202/);
    expect(hits.get("/challenge")).toBe(1);
  });

  it("spaces requests to the same host by at least 2 seconds (fake clock)", async () => {
    const clock = new FakeClock();
    const limiter = new DomainRateLimiter(clock, 2000);
    const times: Record<string, number[]> = {};
    const fetchImpl: typeof fetch = (input, init) => {
      const host = new URL(input instanceof Request ? input.url : String(input)).hostname;
      (times[host] ??= []).push(clock.now());
      return fetch(input, init);
    };
    await Promise.all([
      fetchSource({ url: url("/page") }, { clock, limiter, fetchImpl }),
      fetchSource({ url: url("/page") }, { clock, limiter, fetchImpl }),
      fetchSource({ url: url("/page") }, { clock, limiter, fetchImpl }),
      fetchSource({ url: url("/page", "localhost") }, { clock, limiter, fetchImpl }),
    ]);
    const same = times["127.0.0.1"] ?? [];
    expect(same).toHaveLength(3);
    for (let i = 1; i < same.length; i++)
      expect((same[i] ?? 0) - (same[i - 1] ?? 0)).toBeGreaterThanOrEqual(2000);
    expect(times.localhost).toHaveLength(1);
  });
});

describe("normalisation", () => {
  it("HTML: keeps the main content, drops scripts, menus, header and footer", () => {
    const text = htmlToText(doc("sample.html").toString());
    expect(text).toContain("Fictional VAT guidance");
    expect(text).toContain("The standard rate is fictional.");
    expect(text).toContain("Second rule");
    expect(text).not.toMatch(/SHOULD_GO|alsoGone|color:red/);
  });

  it("HTML: a <main> holding only a breadcrumb does not hide the real content", () => {
    const law = "Article 1. ".repeat(50);
    const html = `<body><main><a href="/">Home</a> › Search</main><div id="law"><p>${law}</p></div><footer>F</footer></body>`;
    const text = htmlToText(html);
    expect(text).toContain("Article 1.");
    expect(text).not.toContain("F\n");
  });

  it("HTML: picks the largest main-content candidate", () => {
    const html = `<body><article>Short teaser</article><article>${"Real body text. ".repeat(40)}</article></body>`;
    expect(htmlToText(html)).toMatch(/^Real body text\./);
  });

  it("PDF: extracts the text", async () => {
    expect(await pdfToText(new Uint8Array(doc("sample.pdf")))).toContain(
      "Fictional VAT Act Art. 1",
    );
  });

  it("RSS and Atom: one line per item", () => {
    expect(feedToText(doc("sample.rss").toString()).split("\n")).toEqual([
      "Mon, 16 Nov 2026 10:00:00 GMT | Amendment one | https://gov.example/a1",
      "Tue, 17 Nov 2026 10:00:00 GMT | Amendment two | https://gov.example/a2",
    ]);
    expect(feedToText(doc("sample.atom").toString())).toBe(
      "2026-11-17T09:00:00Z | Notice A | https://gov.example/n/a",
    );
  });
});

describe("snapshot store", () => {
  it("stores every field with correct hashes", async () => {
    const store = tmpStore();
    const [run] = await fetchSources([source("xx-page", "/page")], store, {
      clock: new FakeClock(),
    });
    const meta = run?.snapshot;
    if (meta === undefined) throw new Error(run?.error ?? "no snapshot");
    const raw = await readFile(join(store.root, meta.raw_path));
    const text = await store.readText(meta);
    expect(meta).toMatchObject({
      source_id: "xx-page",
      fetched_at: "2026-11-17T00:00:00.000Z",
      url: url("/page"),
      final_url: url("/page"),
      http_status: 200,
      content_type: "text/html",
      raw_sha256: sha256(raw),
      text_sha256: sha256(text),
    });
    expect(raw.toString()).toBe(pageBody);
    expect(text).toBe("Version one of the fictional page.");
  });

  it("never overwrites: snapshots are appended and existing blobs are left untouched", async () => {
    const store = tmpStore();
    const base = {
      source_id: "xx",
      url: "u",
      final_url: "u",
      http_status: 200,
      content_type: "text/plain",
    };
    const first = await store.save({
      ...base,
      fetched_at: "2026-11-01T00:00:00.000Z",
      raw: Buffer.from("A"),
      text: "A",
    });
    const before = await stat(join(store.root, first.text_path));
    await new Promise((r) => setTimeout(r, 20));
    const second = await store.save({
      ...base,
      fetched_at: "2026-11-02T00:00:00.000Z",
      raw: Buffer.from("A"),
      text: "A",
    });
    await store.save({
      ...base,
      fetched_at: "2026-11-03T00:00:00.000Z",
      raw: Buffer.from("B"),
      text: "B",
    });
    const after = await stat(join(store.root, first.text_path));
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(second.text_path).toBe(first.text_path);
    const all = await store.list("xx");
    expect(all.map((m) => m.fetched_at)).toEqual([
      "2026-11-01T00:00:00.000Z",
      "2026-11-02T00:00:00.000Z",
      "2026-11-03T00:00:00.000Z",
    ]);
    expect(all[0]).toEqual(first);
    expect(await store.readText(first)).toBe("A");
  });
});

describe("change detection", () => {
  const meta = (fetched_at: string, text: string): SnapshotMeta => ({
    source_id: "xx",
    fetched_at,
    url: "u",
    final_url: "u",
    http_status: 200,
    content_type: "text/html",
    raw_sha256: sha256(text),
    text_sha256: sha256(text),
    raw_path: "r",
    text_path: "t",
  });
  const at = new Date("2026-11-17T12:00:00Z");
  const v1 = "Art. 1 rate is 23%\nArt. 2 applies\nArt. 3 unchanged";

  it("same text: no event", () => {
    expect(detectChange(meta("a", v1), v1, meta("b", v1), v1, at)).toBeUndefined();
  });

  it("different text: event with counts and diff", () => {
    const v2 = "Art. 1 rate is 25%\nArt. 2 applies\nArt. 3 unchanged\nArt. 4 new";
    const e = detectChange(meta("a", v1), v1, meta("b", v2), v2, at);
    expect(e).toMatchObject({
      source_id: "xx",
      lines_added: 2,
      lines_removed: 1,
      structure_changed: false,
    });
    expect(e?.diff_excerpt).toContain("- Art. 1 rate is 23%");
    expect(e?.diff_excerpt).toContain("+ Art. 1 rate is 25%");
    expect(e?.detected_at).toBe("2026-11-17T12:00:00.000Z");
  });

  it("length change over 60%: structure_changed", () => {
    const shrunk = "Art. 1";
    expect(detectChange(meta("a", v1), v1, meta("b", shrunk), shrunk, at)?.structure_changed).toBe(
      true,
    );
    const grown = `${v1}\n${v1}`;
    expect(detectChange(meta("a", v1), v1, meta("b", grown), grown, at)?.structure_changed).toBe(
      true,
    );
  });

  it("fetchSources reports first snapshot, unchanged, then a change", async () => {
    const store = tmpStore();
    const clock = new FakeClock();
    const s = source("xx-live", "/page");
    pageBody = "<main><p>Rate 23%.</p><p>Other text stays.</p></main>";
    expect((await fetchSources([s], store, { clock }))[0]?.first).toBe(true);
    clock.t += 86_400_000;
    const same = await fetchSources([s], store, { clock });
    expect(same[0]?.change).toBeUndefined();
    clock.t += 86_400_000;
    pageBody = "<main><p>Rate 25%.</p><p>Other text stays.</p></main>";
    const changed = await fetchSources([s, source("xx-missing", "/gone")], store, { clock });
    expect(changed[0]?.change).toMatchObject({ lines_added: 1, lines_removed: 1 });
    expect(changed[1]?.error).toMatch(/HTTP 404/);
    const report = formatFetchRuns(changed);
    expect(report).toContain("CHANGED +1 -1");
    expect(report).toContain("✗ xx-missing");
    const events = (await readFile(join(store.root, "changes.jsonl"), "utf8")).trim().split("\n");
    expect(events).toHaveLength(1);
    expect(await store.list("xx-live")).toHaveLength(3);
  });
});

describe("empty pages", () => {
  it("a 200 page with no readable text is a failed attempt, not a snapshot", async () => {
    const store = tmpStore();
    const [run] = await fetchSources([source("xx-js", "/js-only")], store, {
      clock: new FakeClock(),
    });
    expect(run?.error).toMatch(/no readable text .*blocked or JavaScript-only/);
    expect(await store.list("xx-js")).toEqual([]);
    expect((await store.attempts("xx-js")).map((a) => a.ok)).toEqual([false]);
  });
});

describe("source health", () => {
  const now = new Date("2026-11-17T00:00:00Z");
  const day = (d: number) => new Date(now.getTime() - d * 86_400_000).toISOString();
  const ok = (d: number): FetchAttempt => ({ source_id: "xx", at: day(d), ok: true });
  const fail = (d: number): FetchAttempt => ({
    source_id: "xx",
    at: day(d),
    ok: false,
    error: "HTTP 500",
  });

  it("1, 2, 3 failures in a row: failing, failing, unreachable; success again: ok", () => {
    expect(computeHealth([ok(5)], now).state).toBe("ok");
    expect(computeHealth([ok(5), fail(4)], now)).toMatchObject({
      state: "failing",
      consecutiveFailures: 1,
    });
    expect(computeHealth([ok(5), fail(4), fail(3)], now).state).toBe("failing");
    expect(computeHealth([ok(5), fail(4), fail(3), fail(2)], now)).toMatchObject({
      state: "unreachable",
      consecutiveFailures: 3,
      lastError: "HTTP 500",
    });
    expect(computeHealth([ok(5), fail(4), fail(3), fail(2), ok(1)], now)).toMatchObject({
      state: "ok",
      consecutiveFailures: 0,
    });
  });

  it("no successful snapshot in over 30 days (or ever): stale", () => {
    expect(computeHealth([ok(31)], now).state).toBe("stale");
    expect(computeHealth([ok(29)], now).state).toBe("ok");
    expect(computeHealth([], now).state).toBe("stale");
  });

  it("health table fails when a source is unreachable or stale", async () => {
    const store = tmpStore();
    for (const a of [ok(2), fail(1)]) await store.recordAttempt({ ...a, source_id: "xx-a" });
    for (const a of [ok(1)]) await store.recordAttempt({ ...a, source_id: "xx-b" });
    const healthy = formatHealth(
      await sourceHealth([source("xx-a", "/"), source("xx-b", "/")], store, now),
    );
    expect(healthy.failing).toBe(false);
    expect(healthy.output).toMatch(/xx-a\s+failing/);
    const withStale = formatHealth(
      await sourceHealth([source("xx-b", "/"), source("xx-c", "/")], store, now),
    );
    expect(withStale.failing).toBe(true);
    expect(withStale.output).toMatch(/xx-c\s+stale\s+0\s+never/);
  });
});
