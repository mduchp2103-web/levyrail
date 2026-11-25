import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { onTestFinished, test } from "vitest";
import { startWordPressFake } from "../src/index.js";

type PostResponse = {
  title: { raw: string };
  content: { raw: string };
  modified_gmt: string;
  link: string;
  status: string;
};

async function fixture() {
  const server = await startWordPressFake({
    sites: ["tenant-a", "tenant-b"].map((id) => ({
      id,
      username: "technical",
      applicationPassword: id,
      posts: [{ id: 1 }],
    })),
    now: () => new Date("2026-11-24T12:00:00Z"),
  });
  onTestFinished(() => server.close());
  function call(
    site: string,
    {
      password = site,
      body,
      signal,
    }: { password?: string; body?: Record<string, string>; signal?: AbortSignal } = {},
  ) {
    return globalThis.fetch(`${server.siteUrl(site)}/wp-json/wp/v2/posts/1?context=edit`, {
      method: body ? "POST" : "GET",
      headers: {
        authorization: `Basic ${Buffer.from(`technical:${password}`).toString("base64")}`,
        "content-type": "application/json",
      },
      body: body ? JSON.stringify(body) : null,
      signal: signal ?? null,
    });
  }
  return { server, call };
}

test("isolates credentials, posts and write counts across two sites", async () => {
  const { server, call } = await fixture();
  assert.equal((await call("tenant-b", { password: "tenant-a" })).status, 401);
  const before = (await (await call("tenant-a")).json()) as PostResponse;
  const after = (await (
    await call("tenant-a", { body: { status: "publish", title: "Published A" } })
  ).json()) as PostResponse;
  assert.equal(after.title.raw, "Published A");
  assert.equal(after.modified_gmt, before.modified_gmt);
  assert.notEqual(after.link, before.link);
  assert.equal(((await (await call("tenant-b")).json()) as PostResponse).status, "draft");
  assert.equal(server.writeCount("tenant-a"), 1);
  assert.equal(server.writeCount("tenant-b"), 0);
});

test("a post remains published after its write response times out", async () => {
  const { server, call } = await fixture();
  server.dropNextWriteResponse("tenant-a");
  await assert.rejects(
    call("tenant-a", {
      body: { status: "publish", content: "Stored before timeout" },
      signal: globalThis.AbortSignal.timeout(750),
    }),
    { name: "TimeoutError" },
  );
  const published = (await (await call("tenant-a")).json()) as PostResponse;
  assert.equal(published.status, "publish");
  assert.equal(published.content.raw, "Stored before timeout");
  assert.equal(server.writeCount("tenant-a"), 1);
  assert.equal(server.writeCount("tenant-b"), 0);
});

test("serves anonymous pages and configured verification failures independently of REST", async () => {
  const { server, call } = await fixture();
  const a = (await (
    await call("tenant-a", { body: { status: "publish", title: "A", content: "Original" } })
  ).json()) as PostResponse;
  const b = (await (
    await call("tenant-b", { body: { status: "publish", title: "B" } })
  ).json()) as PostResponse;
  assert.match(await (await fetch(a.link)).text(), /class="postid-1".*<h1>A<\/h1>/);
  server.setPublicMode("tenant-a", "missing-marker");
  assert.doesNotMatch(await (await fetch(a.link)).text(), /postid-1/);
  assert.match(await (await fetch(b.link)).text(), /postid-1/);
  server.setPublicMode("tenant-a", "different-content");
  assert.match(await (await fetch(a.link)).text(), /Different content/);
  server.setPublicMode("tenant-a", "foreign-redirect");
  const redirect = await fetch(a.link, { redirect: "manual" });
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.get("location"), "https://foreign.example.invalid/");
  server.setPublicMode("tenant-a", "not-found");
  assert.equal((await fetch(a.link)).status, 404);
  const rest = (await (await call("tenant-a")).json()) as PostResponse;
  assert.equal(rest.content.raw, "Original");
});

test("definitely rejected writes preserve the draft and counters", async () => {
  const { server, call } = await fixture();
  server.rejectNextWrite("tenant-a");
  assert.equal((await call("tenant-a", { body: { status: "publish" } })).status, 403);
  for (const site of ["tenant-a", "tenant-b"]) {
    const post = (await (await call(site)).json()) as PostResponse;
    assert.equal(post.status, "draft");
    assert.equal(server.writeCount(site), 0);
  }
});

test.each(["applied-500", "reset", "delay"] as const)(
  "applies one write before a %s response without affecting the other site",
  async (mode) => {
    const { server, call } = await fixture();
    server.setNextWriteMode("tenant-a", mode === "delay" ? { delayMs: 10_000 } : mode);
    const body = { status: "publish", content: "Applied" };
    if (mode === "reset") {
      await assert.rejects(call("tenant-a", { body }), { name: "TypeError" });
    } else if (mode === "delay") {
      await assert.rejects(call("tenant-a", { body, signal: AbortSignal.timeout(750) }), {
        name: "TimeoutError",
      });
    } else {
      assert.equal((await call("tenant-a", { body })).status, 500);
    }
    const a = (await (await call("tenant-a")).json()) as PostResponse;
    assert.equal(a.status, "publish");
    assert.equal(a.content.raw, "Applied");
    assert.equal(server.writeCount("tenant-a"), 1);
    assert.deepEqual(server.requestLog("tenant-a"), [
      { method: "POST", path: "/tenant-a/wp-json/wp/v2/posts/1" },
      { method: "GET", path: "/tenant-a/wp-json/wp/v2/posts/1" },
    ]);
    assert.equal(server.writeCount("tenant-b"), 0);
    assert.deepEqual(server.requestLog("tenant-b"), []);
    assert.equal((await call("tenant-b", { body })).status, 200);
    assert.equal((await call("tenant-a", { body })).status, 200);
  },
);

test("holds the first write across read-back until released", async () => {
  const { server, call } = await fixture();
  const hold = server.holdNextWrite("tenant-a");
  const connection = new AbortController();
  const write = assert.rejects(
    call("tenant-a", { body: { status: "publish" }, signal: connection.signal }),
    { name: "AbortError" },
  );
  await hold.received;
  connection.abort();
  await write;
  for (let i = 0; i < 2; i++) {
    const draft = (await (await call("tenant-a")).json()) as PostResponse;
    assert.equal(draft.status, "draft");
    assert.equal(server.writeCount("tenant-a"), 0);
  }
  assert.equal((await call("tenant-b", { body: { status: "publish" } })).status, 200);
  hold.release();
  await hold.applied;
  const published = (await (await call("tenant-a")).json()) as PostResponse;
  assert.equal(published.status, "publish");
  assert.equal(server.writeCount("tenant-a"), 1);
  assert.equal(server.writeCount("tenant-b"), 1);
});

test("can return a draft on read-back or edit content without changing modified_gmt", async () => {
  const { server, call } = await fixture();
  const body = { status: "publish", content: "Original" };
  server.setRestReadMode("tenant-a", "draft");
  for (const site of ["tenant-a", "tenant-b"]) {
    const written = (await (await call(site, { body })).json()) as PostResponse;
    const read = (await (await call(site)).json()) as PostResponse;
    assert.equal(written.status, "publish");
    assert.equal(read.status, site === "tenant-a" ? "draft" : "publish");
  }
  server.setRestReadMode("tenant-a", "normal");
  const before = (await (await call("tenant-a")).json()) as PostResponse;
  server.editPostInSameSecond("tenant-a", 1, "Edited");
  const after = (await (await call("tenant-a")).json()) as PostResponse;
  const other = (await (await call("tenant-b")).json()) as PostResponse;
  assert.equal(after.status, "publish");
  assert.equal(after.modified_gmt, before.modified_gmt);
  assert.equal(after.content.raw, "Edited");
  assert.equal(other.content.raw, "Original");
  assert.equal(server.writeCount("tenant-a"), 1);
});

test("scopes additional public verification modes to one site", async () => {
  const { server, call } = await fixture();
  const a = (await (
    await call("tenant-a", { body: { status: "publish", title: "A" } })
  ).json()) as PostResponse;
  const b = (await (
    await call("tenant-b", { body: { status: "publish", title: "B" } })
  ).json()) as PostResponse;
  const modes = [
    "oversized",
    "four-redirects",
    "loopback-redirect",
    "http-redirect",
    "wrong-marker",
    "different-title",
    "server-error",
  ] as const;
  for (const mode of modes) {
    server.setPublicMode("tenant-a", mode);
    const response = await fetch(a.link, { redirect: "manual" });
    switch (mode) {
      case "oversized":
        assert.ok((await response.arrayBuffer()).byteLength > 2 * 1024 * 1024);
        break;
      case "four-redirects": {
        let hop = response;
        for (let i = 0; i < 4; i++) {
          assert.equal(hop.status, 302);
          const location = hop.headers.get("location");
          assert.ok(location);
          hop = await fetch(new URL(location, a.link), { redirect: "manual" });
        }
        assert.equal(hop.status, 200);
        await hop.text();
        break;
      }
      case "loopback-redirect":
        assert.equal(response.status, 302);
        assert.match(response.headers.get("location") ?? "", /^https:\/\/127\.0\.0\.2\//);
        break;
      case "http-redirect":
        assert.equal(response.status, 302);
        assert.match(response.headers.get("location") ?? "", /^http:\/\/localhost\//);
        break;
      case "wrong-marker":
        assert.match(await response.text(), /class="postid-2"/);
        break;
      case "different-title":
        assert.match(await response.text(), /<title>Different title<\/title>/);
        break;
      case "server-error":
        assert.equal(response.status, 500);
        break;
    }
    const other = await fetch(b.link, { redirect: "manual" });
    assert.equal(other.status, 200);
    assert.match(await other.text(), /class="postid-1".*<h1>B<\/h1>/);
  }
  assert.equal(server.writeCount("tenant-a"), 1);
  assert.equal(server.writeCount("tenant-b"), 1);
});

test("authenticates edit-context reads before revealing whether a post exists", async () => {
  const { server } = await fixture();
  for (const site of ["tenant-a", "tenant-b"]) {
    const base = `${server.siteUrl(site)}/wp-json/wp/v2/posts`;
    assert.equal((await fetch(`${base}/1?context=edit`)).status, 401);
    assert.equal((await fetch(`${base}/999?context=edit`)).status, 401);
    const authorization = `Basic ${Buffer.from(`technical:${site}`).toString("base64")}`;
    assert.equal(
      (await fetch(`${base}/999?context=edit`, { headers: { authorization } })).status,
      404,
    );
  }
});

test("isolates REST read failures without applying any writes", async () => {
  const { server, call } = await fixture();
  server.setRestReadMode("tenant-a", "server-error");
  assert.equal((await call("tenant-a")).status, 500);
  assert.equal((await call("tenant-b")).status, 200);
  server.setRestReadMode("tenant-a", "reset");
  await assert.rejects(call("tenant-a"), { name: "TypeError" });
  assert.equal((await call("tenant-b")).status, 200);
  server.setRestReadMode("tenant-a", "drop");
  await assert.rejects(call("tenant-a", { signal: AbortSignal.timeout(750) }), {
    name: "TimeoutError",
  });
  assert.equal((await call("tenant-b")).status, 200);
  assert.equal(server.writeCount("tenant-a"), 0);
  assert.equal(server.writeCount("tenant-b"), 0);
});
