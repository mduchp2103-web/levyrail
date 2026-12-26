# Licensing

The repository is public so that anyone can read and check its code. That does not make it open
source. The root [`LICENSE`](LICENSE) applies to everything except the directories listed below.
This file is the authority on which directories are open. A `LICENSE` file anywhere else does not
make its directory open.

## Open source: Apache License 2.0

Each of these directories holds the Apache License 2.0 text in `LICENSE`, and a `NOTICE`. The
licence covers every file in the directory, generated files included.

| Directory                                                  | What it is                                                                                                                                  |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| [`packages/sdk-ts/`](packages/sdk-ts/)                     | The TypeScript SDK `@levyrail/sdk`. It will also hold the signed-receipt verifier (ADR-018 §6) and the anchor-proof verifier (ADR-023 §4.2) |
| [`sdks/python/`](sdks/python/)                             | The Python SDK `levyrail`. It will also hold the receipt verifier behind `levyrail[verify]` (ADR-018 §6)                                    |
| [`packages/mcp-server/`](packages/mcp-server/)             | The MCP server `@levyrail/mcp-server`                                                                                                       |
| [`packages/langchain/`](packages/langchain/)               | The verify-after package for LangChain and LangGraph, `@levyrail/langchain` (ADR-033)                                                       |
| [`packages/ai-sdk/`](packages/ai-sdk/)                     | The verify-after package for the AI SDK, `@levyrail/ai-sdk` (ADR-033)                                                                       |
| [`packages/openai-agents/`](packages/openai-agents/)       | The verify-after package for the OpenAI Agents SDK, `@levyrail/openai-agents` (ADR-033)                                                     |
| [`packages/claude-agent-sdk/`](packages/claude-agent-sdk/) | The verify-after package for the Claude Agent SDK, `@levyrail/claude-agent-sdk` (ADR-033)                                                   |

- **Build and test inputs** outside these directories stay under the root `LICENSE`. That covers
  `apps/api/openapi.json`, which the SDKs' types are generated from, and `tests/contract/vectors/`,
  which the SDK tests read. They are not part of any published package.
- **Not open: `packages/x402-middleware/`.** It imports proprietary code (`@levyrail/contracts`) at
  run time. It can be opened only after that code moves into an open package, by a later decision.

### Added later

Each entry below gets its own row above, with its `LICENSE` and `NOTICE`, in the PR that creates it:

- **The x402 on-chain verifier** for Base and Solana (ADR-019, ADR-019a). It becomes open only once
  it is its own directory with no proprietary run-time dependency. A directory inside a proprietary
  package is not enough.
- **The shared test vectors** that the open verifiers read:
  - `tests/contract/fixtures/signed-receipts/` (ADR-018 §6);
  - `tests/contract/fixtures/receipt-anchors/` (ADR-023 §9);
  - the chain fixtures of ADR-019a §5.

## Open source: MIT

| Directory                                | What it is                                                                                                                                                                                          |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`examples/`](examples/)                 | Sample code, meant to be copied into your own project                                                                                                                                               |
| [`integrations/n8n/`](integrations/n8n/) | The n8n nodes `@levyrail/n8n-nodes-levyrail` (MIT, as n8n's rules for a verified community node ask). Its built files contain a copy of the SDK, which stays Apache-2.0: see the package's `NOTICE` |

## Before this change

No version of the SDKs or the MCP server has been published to a package registry. Until this
change was merged (PR #1365), the files of `packages/sdk-ts/`, `packages/mcp-server/` and
`sdks/python/` said MIT, and a copy taken from the repository before then keeps that licence. Every published release of
these packages is under the Apache License 2.0.

## Contributions

- **Open directories:** a contribution is made under that directory's licence (Apache License 2.0,
  section 5).
- **Everything else:** contributions are not accepted without a contributor agreement signed with
  Levyrail.
