#!/usr/bin/env node
/**
 * The stdio entry: `LEVYRAIL_API_URL=… LEVYRAIL_API_KEY=… pnpm exec tsx src/main.ts`. A bad
 * configuration stops it with a message on stderr (never the key) and exit code 2.
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ConfigError, loadConfig, type Config } from "./config.js";
import { createServer, verificationsOffered } from "./server.js";

let config: Config;
try {
  config = loadConfig(process.env);
} catch (e) {
  process.stderr.write(
    `levyrail-mcp: ${e instanceof ConfigError ? e.message : "invalid configuration"}\n`,
  );
  process.exit(2);
}
// verify is offered only once the API serves verifications (ADR-032; rule 10)
const verify = await verificationsOffered(config.client);
await createServer(config.client, { apiKey: config.apiKey, verify }).connect(
  new StdioServerTransport(),
);
