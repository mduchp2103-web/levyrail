// Entry point: MCP over stdio, configured from the environment. stdout is the protocol, so every
// message of ours goes to stderr, and none contains the key.
import { createClient } from "@levyrail/sdk";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ConfigError, readConfig } from "./config.js";
import { createLevyrailServer } from "./server.js";

try {
  const config = readConfig(process.env);
  const client = createClient({
    apiKey: config.apiKey,
    ...(config.baseUrl === undefined ? {} : { baseUrl: config.baseUrl }),
  });
  await createLevyrailServer(client).connect(new StdioServerTransport());
} catch (e) {
  process.stderr.write(
    `levyrail-mcp: ${e instanceof ConfigError ? e.message : "failed to start"}\n`,
  );
  process.exit(2);
}
