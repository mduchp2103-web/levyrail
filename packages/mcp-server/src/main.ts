#!/usr/bin/env node
/**
 * The stdio entry: `LEVYRAIL_API_URL=… LEVYRAIL_API_KEY=… pnpm exec tsx src/main.ts`. A bad
 * configuration stops it with a message on stderr (never the key) and exit code 2.
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ConfigError, loadConfig, type Config } from "./config.js";
import { createServer } from "./server.js";

let config: Config;
try {
  config = loadConfig(process.env);
} catch (e) {
  process.stderr.write(
    `levyrail-mcp: ${e instanceof ConfigError ? e.message : "invalid configuration"}\n`,
  );
  process.exit(2);
}
await createServer(config.client, { apiKey: config.apiKey }).connect(new StdioServerTransport());
