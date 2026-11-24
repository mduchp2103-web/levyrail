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
