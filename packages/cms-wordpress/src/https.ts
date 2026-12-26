import { lookup } from "node:dns/promises";
import { once } from "node:events";
import type { IncomingMessage } from "node:http";
import { request } from "node:https";
import { isIP } from "node:net";
import ipaddr from "ipaddr.js";

export class WordPressError extends Error {}

export interface HttpsOptions {
  readonly allowedHosts: ReadonlySet<string>;
  readonly developmentHosts: ReadonlySet<string>;
  readonly ca: string | undefined;
}

type Response = { status: number; location: string | undefined; data?: unknown };

async function exchange(
  url: URL,
  options: HttpsOptions,
  signal: AbortSignal,
  authorization?: string,
  body?: string,
): Promise<Response> {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    !options.allowedHosts.has(host)
  ) {
    throw new WordPressError("blocked_host");
  }
  const addresses = await lookup(host, { all: true });
  const address = addresses[0];
  if (
    !address ||
    addresses.some(({ address }) => {
      const range = ipaddr.process(address).range();
      const dev = ["private", "uniqueLocal", "loopback"].includes(range);
      return range !== "unicast" && !(dev && options.developmentHosts.has(host));
    })
  ) {
    throw new WordPressError("blocked_address");
  }
  signal.throwIfAborted();
  const headers: Record<string, string> = { accept: "application/json" };
  if (authorization !== undefined) headers.authorization = authorization;
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    headers["content-length"] = String(Buffer.byteLength(body));
  }
  const res = await new Promise<IncomingMessage>((resolve, reject) => {
    const req = request(
      url,
      {
        method: body === undefined ? "GET" : "POST",
        signal,
        headers,
        agent: false,
        family: address.family,
        ca: options.ca,
        // Pinned to the checked address, answered on a later turn (F13-1), so that a connection
        // error is always an `error` of the request below.
        lookup: (_host, _options, callback) => {
          setImmediate(() => {
            callback(null, address.address, address.family);
          });
        },
      },
      resolve,
    );
    req.once("error", reject);
    req.end(body);
  });
  const reply = { status: res.statusCode ?? 0, location: res.headers.location };
  const readRejection = body !== undefined && reply.status >= 400 && reply.status < 500;
  if (!readRejection && (reply.status < 200 || reply.status >= 300)) {
    res.destroy();
    return reply;
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of res) {
    if (!Buffer.isBuffer(chunk)) throw new WordPressError("malformed");
    bytes += chunk.length;
    if (bytes > 2_000_000) throw new WordPressError("too_large");
    chunks.push(chunk);
  }
  try {
    const data: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return { ...reply, data };
  } catch {
    if (readRejection) return reply;
    throw new WordPressError("malformed");
  }
}

export async function httpsPostEndpoint(
  start: URL,
  authorization: string,
  options: HttpsOptions,
  body?: string,
) {
  const signal = AbortSignal.timeout(10_000);
  const deadline = once(signal, "abort").then(() => {
    throw new WordPressError("timeout");
  });
  try {
    let url = start;
    for (let redirects = 0; ; redirects++) {
      const sameEndpoint =
        url.origin === start.origin && url.pathname.replace(/\/$/, "") === start.pathname;
      const reply = await Promise.race([
        deadline,
        exchange(url, options, signal, sameEndpoint ? authorization : undefined, body),
      ]);
      // A redirect after POST leaves the outcome ambiguous. Never follow it.
      if (
        body !== undefined ||
        !reply.location ||
        ![301, 302, 303, 307, 308].includes(reply.status)
      )
        return reply;
      if (redirects === 3) throw new WordPressError("redirect_limit");
      if (!URL.canParse(reply.location, url)) throw new WordPressError("blocked_host");
      url = new URL(reply.location, url);
    }
  } catch (error) {
    if (signal.aborted) throw new WordPressError("timeout");
    throw error instanceof WordPressError ? error : new WordPressError("transport");
  }
}

export function developmentHosts() {
  const entries =
    process.env.LEVYRAIL_ENV === "development"
      ? (process.env.LEVYRAIL_DEV_PRIVATE_HOSTS ?? "").split(",")
      : [];
  return new Set(
    entries.map((host) => host.trim().toLowerCase()).filter((host) => host && !isIP(host)),
  );
}
