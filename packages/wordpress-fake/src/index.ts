import { Buffer } from "node:buffer";
import { timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { URL } from "node:url";

const MAX_BODY_BYTES = 1024 * 1024;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((finish) => {
    resolve = finish;
  });
  return { promise, resolve };
}

function matchesCredential(header: string | undefined, expected: Buffer) {
  const supplied = Buffer.from(header ?? "");
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

function send(response: ServerResponse, status: number, value: unknown) {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(value));
}

async function readBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    if (!Buffer.isBuffer(chunk)) throw new Error("Expected binary body");
    bytes += chunk.length;
    if (bytes > MAX_BODY_BYTES) throw new Error("Request body too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function postBody(post: Post, origin: string) {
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
type Post = { id: number; title: string; content: string; status: string; modifiedGmt: string };
type PublicMode =
  | "normal"
  | "not-found"
  | "different-content"
  | "missing-marker"
  | "foreign-redirect"
  | "oversized"
  | "four-redirects"
  | "loopback-redirect"
  | "http-redirect"
  | "wrong-marker"
  | "different-title"
  | "server-error";
type WriteMode =
  | "normal"
  | "drop"
  | "reject"
  | "applied-500"
  | "reset"
  | { delayMs: number }
  | { wait: Promise<boolean>; received: () => void; applied: () => void };
type RestReadMode = "normal" | "draft" | "server-error" | "reset" | "drop";
type RequestEntry = Readonly<{ method: string; path: string }>;
type SiteState = {
  posts: Map<number, Post>;
  credential: Buffer;
  writes: number;
  nextWrite: WriteMode;
  requests: RequestEntry[];
  restReadMode: RestReadMode;
  publicMode: PublicMode;
};
type SiteSeed = {
  readonly id: string;
  readonly username: string;
  readonly applicationPassword: string;
  readonly posts: readonly {
    readonly id: number;
    readonly title?: string;
    readonly content?: string;
  }[];
};

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function servePublic(response: ServerResponse, site: SiteState, postId: number, url: URL): void {
  const post = site.posts.get(postId);
  if (post?.status !== "publish" || site.publicMode === "not-found") {
    response.writeHead(404).end();
    return;
  }
  if (site.publicMode === "foreign-redirect") {
    response.writeHead(302, { location: "https://foreign.example.invalid/" }).end();
    return;
  }
  if (site.publicMode === "server-error") {
    response.writeHead(500).end();
    return;
  }
  if (site.publicMode === "loopback-redirect" || site.publicMode === "http-redirect") {
    const target =
      site.publicMode === "loopback-redirect" ? "https://127.0.0.2" : "http://localhost";
    response.writeHead(302, { location: target + url.pathname }).end();
    return;
  }
  if (site.publicMode === "four-redirects") {
    const hop = Number(url.searchParams.get("fixture-hop"));
    if (Number.isInteger(hop) && hop >= 0 && hop < 4) {
      response.writeHead(302, { location: `${url.pathname}?fixture-hop=${hop + 1}` }).end();
      return;
    }
  }
  const markerId = site.publicMode === "wrong-marker" ? post.id + 1 : post.id;
  const marker = site.publicMode === "missing-marker" ? "" : ` class="postid-${markerId}"`;
  const title = site.publicMode === "different-title" ? "Different title" : escapeHtml(post.title);
  const content =
    site.publicMode === "different-content" ? "Different content" : escapeHtml(post.content);
  response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  if (site.publicMode === "oversized") response.write("x".repeat(2 * 1024 * 1024 + 1));
  response.end(
    `<!doctype html><html><head><title>${title}</title></head><body${marker}><h1>${title}</h1><article>${content}</article></body></html>`,
  );
}

export async function startWordPressFake({
  sites,
  now = () => new Date(),
}: {
  sites: readonly SiteSeed[];
  now?: () => Date;
}) {
  const states = new Map<string, SiteState>();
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
      requests: [],
      restReadMode: "normal",
      nextWrite: "normal",
      publicMode: "normal",
    });
  }

  let origin = "";
  const closing = deferred<false>();
  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", origin);
    const path = url.pathname;
    const siteId = path.split("/")[1] ?? "";
    const state = states.get(siteId);
    state?.requests.push({ method: request.method ?? "", path });
    const publicPath = /^\/([a-z0-9-]+)\/published\/(\d+)\/$/.exec(path);
    if (request.method === "GET" && publicPath && state) {
      servePublic(response, state, Number(publicPath[2]), url);
      return;
    }
    const match = /^\/([a-z0-9-]+)\/(?:wp-json\/)?wp\/v2\/posts\/(\d+)\/?$/.exec(path);
    const post = state?.posts.get(Number(match?.[2]));
    const editRead = request.method === "GET" && url.searchParams.get("context") === "edit";
    if (!match || !state || (!post && !editRead)) {
      send(response, 404, { code: "rest_post_invalid_id" });
      return;
    }
    if (!matchesCredential(request.headers.authorization, state.credential)) {
      send(response, 401, { code: "incorrect_password" });
      return;
    }
    if (!post) {
      send(response, 404, { code: "rest_post_invalid_id" });
      return;
    }
    const siteOrigin = `${origin}/${siteId}`;
    if (request.method === "GET") {
      switch (state.restReadMode) {
        case "server-error":
          send(response, 500, { code: "fixture_read_response_error" });
          break;
        case "reset":
          response.socket?.resetAndDestroy();
          break;
        case "drop":
          break;
        default:
          send(
            response,
            200,
            postBody(
              state.restReadMode === "draft" ? { ...post, status: "draft" } : post,
              siteOrigin,
            ),
          );
      }
      return;
    }
    if (request.method !== "POST") {
      send(response, 405, { code: "rest_no_route" });
      return;
    }
    let body: unknown;
    try {
      body = await readBody(request);
    } catch {
      send(response, 400, { code: "rest_invalid_json" });
      return;
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      send(response, 400, { code: "rest_invalid_param" });
      return;
    }
    const payload = body as Record<string, unknown>;
    if (
      (payload.title !== undefined && typeof payload.title !== "string") ||
      (payload.content !== undefined && typeof payload.content !== "string") ||
      (payload.status !== undefined && payload.status !== "draft" && payload.status !== "publish")
    ) {
      send(response, 400, { code: "rest_invalid_param" });
      return;
    }
    const mode = state.nextWrite;
    state.nextWrite = "normal";
    if (mode === "reject") {
      send(response, 403, { code: "rest_cannot_edit" });
      return;
    }
    if (typeof mode === "object" && "wait" in mode) {
      mode.received();
      if (!(await Promise.race([mode.wait, closing.promise]))) return;
    }
    Object.assign(post, {
      title: payload.title ?? post.title,
      content: payload.content ?? post.content,
      status: payload.status ?? post.status,
      modifiedGmt: now().toISOString().slice(0, 19),
    });
    state.writes++;
    if (typeof mode === "object" && "applied" in mode) mode.applied();
    if (mode === "drop") return;
    if (mode === "reset") {
      response.socket?.resetAndDestroy();
      return;
    }
    if (mode === "applied-500") {
      send(response, 500, { code: "fixture_write_response_error" });
      return;
    }
    const result = postBody(post, siteOrigin);
    if (typeof mode === "object" && "delayMs" in mode) {
      const timer = setTimeout(() => {
        send(response, 200, result);
      }, mode.delayMs);
      response.once("close", () => {
        clearTimeout(timer);
      });
      return;
    }
    if (!response.destroyed) send(response, 200, result);
  }

  const server = createServer((request, response) => {
    void handle(request, response).catch(() => {
      if (response.headersSent) response.destroy();
      else send(response, 500, { code: "fixture_error" });
    });
  });

  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Expected TCP address");
  origin = `http://127.0.0.1:${address.port}`;
  function siteState(id: string) {
    const state = states.get(id);
    if (!state) throw new Error("Unknown fixture site");
    return state;
  }
  return {
    siteUrl(id: string) {
      siteState(id);
      return `${origin}/${id}`;
    },
    writeCount: (id: string) => siteState(id).writes,
    dropNextWriteResponse(id: string) {
      siteState(id).nextWrite = "drop";
    },
    rejectNextWrite(id: string) {
      siteState(id).nextWrite = "reject";
    },
    setNextWriteMode(id: string, mode: "applied-500" | "reset" | { delayMs: number }) {
      siteState(id).nextWrite = mode;
    },
    holdNextWrite(id: string) {
      const gate = deferred<boolean>();
      const start = deferred<undefined>();
      const finish = deferred<undefined>();
      siteState(id).nextWrite = {
        wait: gate.promise,
        received: () => {
          start.resolve(undefined);
        },
        applied: () => {
          finish.resolve(undefined);
        },
      };
      return {
        received: start.promise,
        release: () => {
          gate.resolve(true);
        },
        applied: finish.promise,
      };
    },
    setRestReadMode(id: string, mode: RestReadMode) {
      siteState(id).restReadMode = mode;
    },
    editPostInSameSecond(id: string, postId: number, content: string) {
      const post = siteState(id).posts.get(postId);
      if (!post) throw new Error("Unknown fixture post");
      post.content = content;
    },
    // Snapshot only methods and paths. Never capture credentials, queries or content.
    requestLog: (id: string): readonly RequestEntry[] =>
      siteState(id).requests.map((entry) => ({ ...entry })),
    setPublicMode(id: string, mode: PublicMode) {
      siteState(id).publicMode = mode;
    },
    async close() {
      closing.resolve(false);
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}
