/**
 * The HTTP entry process: `LEVYRAIL_API_URL=… PORT=3000 pnpm exec tsx src/http-main.ts`. A bad
 * configuration stops it with a message on stderr and exit code 2. It logs nothing per request.
 */
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { ConfigError } from "./config.js";
import { createHttpHandler, loadHttpConfig, type HttpConfig } from "./http.js";
import { loadRateConfig, type RateConfig } from "./rate-limit.js";

let config: HttpConfig;
let rate: RateConfig;
try {
  config = loadHttpConfig(process.env);
  rate = loadRateConfig(process.env);
} catch (e) {
  process.stderr.write(
    `levyrail-mcp-http: ${e instanceof ConfigError ? e.message : "invalid configuration"}\n`,
  );
  process.exit(2);
}
const handle = createHttpHandler(config, { rate });

const server = createServer((incoming, outgoing) => {
  // The whole listener is inside the try: nothing a client sends can throw out of it. Only the
  // path is read from the URL (the base is fixed), never the client's Host header.
  void (async () => {
    try {
      const hasBody = incoming.method !== "GET" && incoming.method !== "HEAD";
      const request = new Request(`http://localhost${incoming.url ?? "/"}`, {
        method: incoming.method ?? "GET",
        headers: Object.entries(incoming.headers).flatMap(([k, v]) =>
          v === undefined ? [] : [[k, Array.isArray(v) ? v.join(", ") : v] as [string, string]],
        ),
        ...(hasBody ? { body: Readable.toWeb(incoming) as ReadableStream, duplex: "half" } : {}),
      });
      const response = await handle(request, { remoteAddress: incoming.socket.remoteAddress });
      outgoing.writeHead(response.status, Object.fromEntries(response.headers));
      outgoing.end(Buffer.from(await response.arrayBuffer()));
    } catch {
      // nothing from the cause is written: it could carry the key; a bad request line is a 400
      if (!outgoing.headersSent) outgoing.writeHead(400, { "content-type": "application/json" });
      outgoing.end('{"error":"bad_request"}');
    }
  })();
});
server.listen(config.port, () => {
  process.stderr.write(`levyrail-mcp-http: listening on ${String(config.port)}\n`);
});

// F16-51: the image starts this file with `node`, which as the first process of a container has no
// default action for SIGTERM: without a handler a stop would wait for the platform's SIGKILL and
// cut requests in flight. Stop taking connections, let the requests in flight finish for a few
// seconds, then end.
const SHUTDOWN_GRACE_MS = 5_000;
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => {
    process.stderr.write(`levyrail-mcp-http: ${signal}, closing\n`);
    server.close(() => {
      process.exit(0);
    });
    server.closeIdleConnections();
    setTimeout(() => {
      server.closeAllConnections();
      process.exit(0);
    }, SHUTDOWN_GRACE_MS).unref();
  });
}
