# The npm packages, and how to build them from the repository

| Package                                                                                            | What it is                                |
| -------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| `@levyrail/sdk`                                                                                    | the TypeScript SDK; the others need it    |
| `@levyrail/mcp-server`                                                                             | the MCP server, command `levyrail-mcp`    |
| `@levyrail/ai-sdk`, `@levyrail/langchain`, `@levyrail/claude-agent-sdk`, `@levyrail/openai-agents` | verify-after for one agent framework each |

The n8n node has its own page: [`integrations/n8n/README.md`](../../integrations/n8n/README.md).

If npm does not find a package, its first release is not out yet. A folder of the repository cannot be installed as it
is, because its `exports` point at the TypeScript source. Build and pack it, with Node.js 24 and pnpm 10, from the
repository root:

```sh
pnpm install
for p in sdk-ts ai-sdk; do # the SDK, then the folder of the package you want
  (cd packages/$p && pnpm build && pnpm pack --pack-destination <absolute folder outside the repository>)
done
```

Then, in your project, install both files at once:

```sh
npm install <that folder>/levyrail-sdk-*.tgz <that folder>/levyrail-ai-sdk-*.tgz
```
