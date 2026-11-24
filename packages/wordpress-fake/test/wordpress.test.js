import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import test from "node:test";
import { startWordPressFake } from "../src/index.js";

async function fixture(t) {
  const server = await startWordPressFake({
    sites: ["tenant-a", "tenant-b"].map((id) => ({
      id,
      username: "technical",
      applicationPassword: id,
      posts: [{ id: 1 }],
    })),
    now: () => new Date("2026-11-24T12:00:00Z"),
  });
  t.after(() => server.close());
  function call(site, { password = site, body, signal } = {}) {
    return globalThis.fetch(`${server.siteUrl(site)}/wp-json/wp/v2/posts/1?context=edit`, {
      method: body ? "POST" : "GET",
      headers: {
        authorization: `Basic ${Buffer.from(`technical:${password}`).toString("base64")}`,
        "content-type": "application/json",
      },
      body: body && JSON.stringify(body),
      signal,
    });
  }
  return { server, call };
}

test("isolates credentials, posts and write counts across two sites", async (t) => {
  const { server, call } = await fixture(t);
  assert.equal((await call("tenant-b", { password: "tenant-a" })).status, 401);
  const before = await (await call("tenant-a")).json();
  const after = await (
    await call("tenant-a", { body: { status: "publish", title: "Published A" } })
  ).json();
  assert.equal(after.title.raw, "Published A");
  assert.equal(after.modified_gmt, before.modified_gmt);
  assert.notEqual(after.link, before.link);
  assert.equal((await (await call("tenant-b")).json()).status, "draft");
  assert.equal(server.writeCount("tenant-a"), 1);
  assert.equal(server.writeCount("tenant-b"), 0);
});

test("a post remains published after its write response times out", async (t) => {
  const { server, call } = await fixture(t);
  server.dropNextWriteResponse("tenant-a");
  await assert.rejects(
    call("tenant-a", {
      body: { status: "publish", content: "Stored before timeout" },
      signal: globalThis.AbortSignal.timeout(750),
    }),
    { name: "TimeoutError" },
  );
  const published = await (await call("tenant-a")).json();
  assert.equal(published.status, "publish");
  assert.equal(published.content.raw, "Stored before timeout");
  assert.equal(server.writeCount("tenant-a"), 1);
  assert.equal(server.writeCount("tenant-b"), 0);
});
