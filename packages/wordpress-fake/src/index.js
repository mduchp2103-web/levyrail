import { Buffer } from "node:buffer";
import { timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { URL } from "node:url";

const MAX_BODY_BYTES = 1024 * 1024;

function matchesCredential(header, expected) {
  const supplied = Buffer.from(header ?? "");
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

function send(response, status, value) {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(value));
}

async function readBody(request) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > MAX_BODY_BYTES) throw new Error("Request body too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function postBody(post, origin) {
  return {
    id: post.id,
    status: post.status,
    modified_gmt: post.modifiedGmt,
    title: { raw: post.title },
    content: { raw: post.content },
    link: post.status === "publish" ? `${origin}/published/${post.id}/` : `${origin}/?p=${post.id}`,
  };
}

/**
 * Starts a loopback HTTP fixture. Each configured site has its own URL prefix, credentials,
 * posts and counters. Closing the fixture disconnects intentionally unanswered writes.
 */
export async function startWordPressFake({ sites, now = () => new Date() }) {
  const states = new Map();
  for (const site of sites) {
    if (!/^[a-z0-9-]+$/.test(site.id) || states.has(site.id)) {
      throw new Error("Site IDs must be unique URL segments");
    }
    const posts = new Map(
      site.posts.map(({ id, title = "", content = "" }) => [
        id,
        { id, title, content, status: "draft", modifiedGmt: now().toISOString().slice(0, 19) },
      ]),
    );
    const password = site.applicationPassword.replaceAll(" ", "");
    const credentials = Buffer.from(`${site.username}:${password}`).toString("base64");
    states.set(site.id, {
      posts,
      credential: Buffer.from(`Basic ${credentials}`),
      writes: 0,
      dropNextResponse: false,
    });
  }

  let origin;
  const server = createServer(async (request, response) => {
    const path = new URL(request.url, origin).pathname;
    const match = /^\/([a-z0-9-]+)\/(?:wp-json\/)?wp\/v2\/posts\/(\d+)\/?$/.exec(path);
    const state = match && states.get(match[1]);
    const post = state?.posts.get(Number(match[2]));
    if (!state || !post) return send(response, 404, { code: "rest_post_invalid_id" });
    if (!matchesCredential(request.headers.authorization, state.credential)) {
      return send(response, 401, { code: "incorrect_password" });
    }
    const siteOrigin = `${origin}/${match[1]}`;
    if (request.method === "GET") return send(response, 200, postBody(post, siteOrigin));
    if (request.method !== "POST") return send(response, 405, { code: "rest_no_route" });
    let payload;
    try {
      payload = await readBody(request);
    } catch {
      return send(response, 400, { code: "rest_invalid_json" });
    }
    if (
      !payload ||
      typeof payload !== "object" ||
      Array.isArray(payload) ||
      (payload.title !== undefined && typeof payload.title !== "string") ||
      (payload.content !== undefined && typeof payload.content !== "string") ||
      (payload.status !== undefined && !["draft", "publish"].includes(payload.status))
    ) {
      return send(response, 400, { code: "rest_invalid_param" });
    }
    Object.assign(post, {
      title: payload.title ?? post.title,
      content: payload.content ?? post.content,
      status: payload.status ?? post.status,
      modifiedGmt: now().toISOString().slice(0, 19),
    });
    state.writes++;
    if (state.dropNextResponse) {
      state.dropNextResponse = false;
      return;
    }
    send(response, 200, postBody(post, siteOrigin));
  });

  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  origin = `http://127.0.0.1:${server.address().port}`;
  function siteState(id) {
    const state = states.get(id);
    if (!state) throw new Error("Unknown fixture site");
    return state;
  }
  return {
    siteUrl(id) {
      siteState(id);
      return `${origin}/${id}`;
    },
    writeCount: (id) => siteState(id).writes,
    dropNextWriteResponse(id) {
      siteState(id).dropNextResponse = true;
    },
    async close() {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}
