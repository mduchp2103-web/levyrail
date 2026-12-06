/**
 * The HTTP entry process: `LEVYRAIL_API_URL=… PORT=3000 pnpm exec tsx src/http-main.ts`. A bad
 * configuration stops it with a message on stderr and exit code 2. It logs nothing per request.
 */
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { ConfigError } from "./config.js";
import { createHttpHandler, loadHttpConfig, type HttpConfig } from "./http.js";

let config: HttpConfig;
try {
  config = loadHttpConfig(process.env);
} catch (e) {
  process.stderr.write(
    `levyrail-mcp-http: ${e instanceof ConfigError ? e.message : "invalid configuration"}\n`,
  );
  process.exit(2);
}
const handle = createHttpHandler(config);

const server = createServer((incoming, outgoing) => {
  const host = incoming.headers.host ?? "localhost";
  const hasBody = incoming.method !== "GET" && incoming.method !== "HEAD";
  const request = new Request(`http://${host}${incoming.url ?? "/"}`, {
    method: incoming.method ?? "GET",
    headers: Object.entries(incoming.headers).flatMap(([k, v]) =>
      v === undefined ? [] : [[k, Array.isArray(v) ? v.join(", ") : v] as [string, string]],
    ),
    ...(hasBody ? { body: Readable.toWeb(incoming) as ReadableStream, duplex: "half" } : {}),
  });
  handle(request)
    .then(async (response) => {
      outgoing.writeHead(response.status, Object.fromEntries(response.headers));
      outgoing.end(Buffer.from(await response.arrayBuffer()));
    })
    .catch(() => {
      // nothing from the cause is written: it could carry the key
      outgoing.writeHead(500, { "content-type": "application/json" });
      outgoing.end('{"error":"internal_error"}');
    });
});
server.listen(config.port, () => {
  process.stderr.write(`levyrail-mcp-http: listening on ${String(config.port)}\n`);
});
