#!/usr/bin/env node
/**
 * The stdio entry: `LEVYRAIL_API_URL=… LEVYRAIL_API_KEY=… pnpm exec tsx src/main.ts`. A bad
 * configuration stops it with a message on stderr (never the key) and exit code 2.
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { apiUrlOf, ConfigError, loadConfig, verifyOffered, type Config } from "./config.js";
import { confirmationsOffered, createServer, verificationsOffered } from "./server.js";

let config: Config;
try {
  config = loadConfig(process.env);
} catch (e) {
  process.stderr.write(
    `levyrail-mcp: ${e instanceof ConfigError ? e.message : "invalid configuration"}\n`,
  );
  process.exit(2);
}
// verify is offered only once the API serves verifications (ADR-032; rule 10), unless
// LEVYRAIL_MCP_VERIFY says on or off
const [verify, confirmations] = await Promise.all([
  verifyOffered(config.verify, () => verificationsOffered(config.client)),
  // the address was checked by loadConfig
  confirmationsOffered(apiUrlOf(process.env)).then((yes) => yes === true),
]);
await createServer(config.client, {
  apiKey: config.apiKey,
  verify,
  confirmations,
  // ADR-038 §8 A1 (proposed): only with LEVYRAIL_MCP_PUBLIC_CHECK=on
  ...(config.publicCheck === true ? { publicCheck: { baseUrl: apiUrlOf(process.env) } } : {}),
}).connect(new StdioServerTransport());
