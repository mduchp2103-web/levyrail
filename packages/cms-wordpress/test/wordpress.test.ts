import { execFileSync } from "node:child_process";
import * as dns from "node:dns/promises";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cmsContentHash } from "@levyrail/contracts";
import { startWordPressFake } from "@levyrail/wordpress-fake";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WordPressAdapter } from "../src/index.js";

vi.mock("node:dns/promises", { spy: true });

function seed(id: string) {
  return {
    id,
    username: "editor",
    applicationPassword: `fixture-password-${id}`,
    posts: [{ id: 1, title: id }],
  };
}
const [a, b] = [seed("a"), seed("b")];
const payload = { postId: "1", title: "Cafe\u0301", content: "line\r\nbreak" };
let fake: Awaited<ReturnType<typeof startWordPressFake>>;
let proxy: ReturnType<typeof createServer>;
let port: number;
let ca: string;
let requests: string[];
let mode: "forward" | "redirect" | "unavailable" | "malformed" | "ambiguous-403" | "accepted-draft";

beforeEach(async () => {
  vi.stubEnv("LEVYRAIL_ENV", "development");
  vi.stubEnv("LEVYRAIL_DEV_PRIVATE_HOSTS", "localhost");
  fake = await startWordPressFake({ sites: [a, b] });
  requests = [];
  mode = "forward";
  const dir = mkdtempSync(join(tmpdir(), "levyrail-wordpress-"));
  try {
    const cert = join(dir, "cert.pem");
    const key = join(dir, "key.pem");
    const args = "req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=localhost";
    execFileSync(
      "openssl",
      [...args.split(" "), "-addext", "subjectAltName=DNS:localhost", "-out", cert, "-keyout", key],
      {
        stdio: "ignore",
      },
    );
    ca = readFileSync(cert, "utf8");
    proxy = createServer({ key: readFileSync(key), cert: ca }, (incoming, outgoing) => {
      requests.push(`${incoming.method} ${incoming.url}`);
      if (mode === "redirect")
        return outgoing.writeHead(302, { location: "https://foreign.invalid/" }).end();
      if (mode === "unavailable") return outgoing.writeHead(503).end();
      if (mode === "malformed") return outgoing.writeHead(200).end("{");
      if (mode === "ambiguous-403") return outgoing.writeHead(403).end("proxy rejection");
      if (mode === "accepted-draft") {
        return outgoing.writeHead(200).end(
          JSON.stringify({
            id: 1,
            status: "draft",
            modified_gmt: "2026-11-24T00:00:00",
            title: { raw: "Draft" },
            content: { raw: "" },
            link: "https://localhost/?p=1",
          }),
        );
      }
      const upstream = request(
        new URL(incoming.url ?? "/", fake.siteUrl("a")),
        {
          method: incoming.method ?? "GET",
          headers: incoming.headers,
        },
        (res) => res.pipe(outgoing.writeHead(res.statusCode ?? 502, res.headers)),
      );
      upstream.on("error", () => outgoing.destroy());
      outgoing.on("close", () => upstream.destroy());
      incoming.pipe(upstream);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  proxy.listen(0);
  await once(proxy, "listening");
  const addr = proxy.address();
  if (addr === null || typeof addr === "string") throw new Error("Missing test port");
  port = addr.port;
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  const closed = once(proxy, "close");
  proxy.close();
  proxy.closeAllConnections();
  await Promise.all([closed, fake.close()]);
});

function client(seed: typeof a, credential = seed) {
  const site = {
    id: seed.id,
    baseUrl: `https://localhost:${port}/${seed.id}`,
    credentialRef: seed.id,
  };
  return {
    site,
    adapter: new WordPressAdapter({ ...credential, site, allowedHosts: ["localhost"], ca }),
  };
}

it("reads and publishes both sites and keeps credentials site-scoped", async () => {
  const first = client(a);
  const second = client(b);
  const wrong = client(b, a).adapter;
  await expect(first.adapter.readPost(second.site, "1")).rejects.toThrow("wrong_site");
  const denied = await wrong.publishPost(second.site, payload);
  expect(denied).toMatchObject({ kind: "failed", httpStatus: 401 });
  for (const { site, adapter } of [first, second]) {
    const draft = await adapter.readPost(site, "1");
    expect(draft).toMatchObject({ status: "draft", title: site.id });
    await expect(adapter.publishPost(site, payload)).resolves.toMatchObject({ kind: "succeeded" });
    const published = await adapter.readPost(site, "1");
    expect(published).toMatchObject({ ...payload, status: "publish" });
    expect(cmsContentHash(published.title, published.content)).toBe(
      cmsContentHash("Café", "line\nbreak"),
    );
    expect(fake.writeCount(site.id)).toBe(1);
  }
});

it("returns unknown after an applied write times out and sends exactly one request", async () => {
  const { site, adapter } = client(a);
  fake.dropNextWriteResponse("a");
  const result = await adapter.publishPost(site, payload);
  expect(result).toEqual({ kind: "unknown", reason: "timeout" });
  expect(requests).toEqual(["POST /a/wp-json/wp/v2/posts/1?context=edit"]);
  expect([fake.writeCount("a"), fake.writeCount("b")]).toEqual([1, 0]);
}, 15_000);

it("distinguishes definite rejection from 5xx and malformed replies without resending", async () => {
  const { site, adapter } = client(a);
  fake.rejectNextWrite("a");
  const rejected = await adapter.publishPost(site, payload);
  expect(rejected).toMatchObject({ kind: "failed", httpStatus: 403 });
  expect(fake.writeCount("a")).toBe(0);
  mode = "unavailable";
  const unavailable = await adapter.publishPost(site, payload);
  expect(unavailable).toEqual({ kind: "unknown", reason: "http_503" });
  mode = "malformed";
  const malformed = await adapter.publishPost(site, payload);
  expect(malformed).toEqual({ kind: "unknown", reason: "malformed" });
  expect(requests).toHaveLength(3);
  expect([fake.writeCount("a"), fake.writeCount("b")]).toEqual([0, 0]);
});

it("refuses a foreign redirect without following it", async () => {
  const { site, adapter } = client(a);
  mode = "redirect";
  await expect(adapter.readPost(site, "1")).rejects.toThrow("blocked_host");
  await expect(adapter.publishPost(site, payload)).resolves.toMatchObject({ kind: "unknown" });
  expect(requests).toHaveLength(2);
});

it("requires an exact development hostname allowance before connecting to loopback", async () => {
  const { site, adapter } = client(a);
  await expect(adapter.readPost(site, "1")).resolves.toMatchObject({ status: "draft" });
  for (const [env, hosts] of [
    ["development", ""],
    [undefined, "localhost"],
    ["production", "localhost"],
    ["staging", "localhost"],
    ["test", "localhost"],
  ]) {
    vi.stubEnv("LEVYRAIL_ENV", env);
    vi.stubEnv("LEVYRAIL_DEV_PRIVATE_HOSTS", hosts);
    if (env !== "development") {
      expect(() => client(a)).toThrow("dev_ca_outside_development");
    }
    const withoutCustomCA = new WordPressAdapter({ ...a, site, allowedHosts: ["localhost"] });
    await expect(withoutCustomCA.readPost(site, "1")).rejects.toThrow("blocked_address");
  }
  expect(requests).toHaveLength(1);
});

it("refuses link-local DNS results even for an allowed development host", async () => {
  const resolver: {
    lookup: (
      host: string,
      options: { all: true },
    ) => Promise<{ address: string; family: number }[]>;
  } = dns;
  vi.mocked(resolver.lookup).mockResolvedValueOnce([{ address: "169.254.1.10", family: 4 }]);
  const { site, adapter } = client(a);
  await expect(adapter.readPost(site, "1")).rejects.toThrow("blocked_address");
  expect(requests).toHaveLength(0);
});

it("keeps the password out of thrown errors, results and console output", async () => {
  const logs = (["log", "info", "warn", "error", "debug"] as const).map((method) =>
    vi.spyOn(console, method).mockImplementation(() => undefined),
  );
  const { site, adapter } = client(b, a);
  const error: unknown = await adapter.readPost(site, "1").catch((failure: unknown) => failure);
  expect(error).toBeInstanceOf(Error);
  const result = await adapter.publishPost(site, payload);
  const diagnostics = JSON.stringify([
    String(error),
    error,
    result,
    logs.map((log) => log.mock.calls),
  ]);
  expect(diagnostics).not.toContain(a.applicationPassword);
  expect(diagnostics).not.toContain(
    Buffer.from(`${a.username}:${a.applicationPassword}`).toString("base64"),
  );
});

it("keeps an unconfirmed 4xx ambiguous and leaves accepted content verification to the verifier", async () => {
  const { site, adapter } = client(a);
  mode = "ambiguous-403";
  await expect(adapter.publishPost(site, payload)).resolves.toEqual({
    kind: "unknown",
    reason: "http_403",
  });
  mode = "accepted-draft";
  await expect(adapter.publishPost(site, payload)).resolves.toMatchObject({
    kind: "succeeded",
    post: { status: "draft" },
  });
  expect(requests).toHaveLength(2);
  expect([fake.writeCount("a"), fake.writeCount("b")]).toEqual([0, 0]);
});

it("unpublishes by status alone: one request, the post's own text kept, site-scoped (ADR-020 §3.2)", async () => {
  const first = client(a);
  const second = client(b);
  const wrong = client(b, a).adapter;
  await expect(wrong.unpublishPost(second.site, { postId: "1" })).resolves.toMatchObject({
    kind: "failed",
    httpStatus: 401,
  });
  await expect(first.adapter.unpublishPost(second.site, { postId: "1" })).resolves.toEqual({
    kind: "failed",
    errorClass: "wrong_site",
    httpStatus: null,
  });
  for (const { site, adapter } of [first, second]) {
    await adapter.publishPost(site, payload);
    // Someone edits the published text: the undo sends no text, so the edit stays.
    fake.editPostInSameSecond(site.id, 1, "edited by hand");
    requests.length = 0;
    const r = await adapter.unpublishPost(site, { postId: "1" });
    expect(r).toMatchObject({ kind: "succeeded", post: { status: "draft", title: payload.title } });
    expect(requests).toEqual([`POST /${site.id}/wp-json/wp/v2/posts/1?context=edit`]);
    expect(await adapter.readPost(site, "1")).toMatchObject({
      status: "draft",
      title: payload.title,
      content: "edited by hand",
    });
    expect(fake.writeCount(site.id)).toBe(2);
  }
});

it("an unpublish whose response is lost is unknown and is not sent again", async () => {
  const { site, adapter } = client(a);
  fake.dropNextWriteResponse("a");
  await expect(adapter.unpublishPost(site, { postId: "1" })).resolves.toEqual({
    kind: "unknown",
    reason: "timeout",
  });
  expect(requests).toEqual(["POST /a/wp-json/wp/v2/posts/1?context=edit"]);
  fake.rejectNextWrite("a");
  await expect(adapter.unpublishPost(site, { postId: "1" })).resolves.toMatchObject({
    kind: "failed",
    httpStatus: 403,
  });
  await expect(adapter.unpublishPost(site, { postId: "x" })).resolves.toEqual({
    kind: "failed",
    errorClass: "invalid_post_id",
    httpStatus: null,
  });
  expect([fake.writeCount("a"), fake.writeCount("b")]).toEqual([1, 0]);
}, 15_000);
