# Levyrail action provider for AgentKit

An action provider for [AgentKit](https://github.com/coinbase/agentkit) agents: propose an action to
Levyrail, read where it stands, check the budget, report what happened and read the receipt, over
the public v1 API (`docs/api-spec-v1.md`; where this page differs, it wins). Levyrail is not
affiliated with AgentKit's authors. Design: `docs/adr/ADR-024-agentkit-action-provider.md`.

## Status

- Not published to npm, and `private` in this repository.
- Checked against `@coinbase/agentkit` **0.10.4**, locally, with the isolated check below. No other
  version has been checked.
- `pay_x402`, which pays an approved x402 action from the agent's wallet, is not in this version.

## Use

```ts
import { AgentKit } from "@coinbase/agentkit";
import { levyrailActionProvider } from "@levyrail/agentkit";

const agentkit = await AgentKit.from({
  walletProvider,
  actionProviders: [levyrailActionProvider({ apiKey: process.env.LEVYRAIL_API_KEY! })],
});
```

- `apiKey` is the agent's Levyrail key (`lr_test_…` or `lr_live_…`). The key decides whose actions
  these are: no action takes an org, a client, an agent or a token. The key never appears in an
  answer.
- `baseUrl` follows the SDK's rule: `https://`, or `http://` to a loopback host only.
- The provider answers for Base (`eip155:8453`, `eip155:84532`) and Solana (mainnet, devnet). Which
  of them Levyrail accepts, and whether mainnet is on, is the server's answer.

## Actions

Named exactly as the tools of the MCP server (`docs/integrations/mcp-server.md`), not prefixed with
the provider's name: `propose_action`, `check_budget`, `get_action`, `list_actions`,
`report_result`, `get_receipt`. Their inputs, descriptions and answers are the MCP server's, stated
once in `@levyrail/sdk`; a failed call's text starts with `Error: `.

- A proposal is not permission, and nothing here executes an action.
- Amounts are decimal strings of micro-units (1e-6), never numbers.
- `report_result` asks for the execution token and uses it inside one call. It refuses an
  `x402.payment` action, which only `pay_x402` reports.
- Nothing here makes a result verified: Levyrail checks it separately.

## Dependencies

- `@levyrail/sdk`.
- Peer dependencies: `@coinbase/agentkit` `^0.10.4` and `zod` `^3.25.76`, the tested minimums. The
  package never imports AgentKit: `src/agentkit.ts` states the part of its types the package uses,
  and `tsc` checks it against the declarations of 0.10.4 in `vendor/` (each with its SHA-256). The
  workspace installs no peer by itself (`autoInstallPeers: false`), so AgentKit is not part of the
  repository's install.

## The isolated check

Against the real AgentKit, from its own npm lockfile, outside the pnpm workspace (after
`pnpm install` at the root):

```sh
cd integrations/agentkit/compat
npm ci --ignore-scripts
../../../node_modules/.bin/tsc -p tsconfig.json
../../../node_modules/.bin/tsx check.js
```

It checks that the vendored declarations are the installed ones, that the provider type-checks as
AgentKit's `ActionProvider`, and that AgentKit lists the six actions on a supported network, none on
another, and runs one against the mock API. It is not in CI yet.
