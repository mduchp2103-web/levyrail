# Licensing

The repository is public so that anyone can read and check its code. That does not make it open
source. The root [`LICENSE`](LICENSE) applies to everything except the directories listed below.

## Open source: Apache License 2.0

Each of these directories holds its own `LICENSE` (the Apache License 2.0 text) and `NOTICE`.

| Directory                                                | What it is                                                                                                                                               |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`packages/sdk-ts/`](packages/sdk-ts/)                   | The TypeScript SDK `@levyrail/sdk`. It also holds the signed-receipt verifier (`verifyReceipt`, ADR-018 §6) and the anchor-proof verifier (ADR-023 §4.2) |
| [`sdks/python/`](sdks/python/)                           | The Python SDK `levyrail`, including `levyrail.verify_receipt` behind `levyrail[verify]`                                                                 |
| [`packages/mcp-server/`](packages/mcp-server/)           | The MCP server `@levyrail/mcp-server`                                                                                                                    |
| [`packages/x402-middleware/`](packages/x402-middleware/) | The x402 middleware `@levyrail/x402-middleware`                                                                                                          |

### Added later

Each entry below gets its own `LICENSE` and `NOTICE` in the PR that creates it:

- **The x402 on-chain verifier** for Base and Solana (ADR-019, ADR-019a). It becomes open only once
  it is its own directory. A directory inside a proprietary package is not enough.
- **The shared test vectors** that the open verifiers read:
  - `tests/contract/fixtures/signed-receipts/` (ADR-018 §6);
  - `tests/contract/fixtures/receipt-anchors/` (ADR-023 §9);
  - the chain fixtures of ADR-019a §5.

## Open source: MIT

| Directory                | What it is                                            |
| ------------------------ | ----------------------------------------------------- |
| [`examples/`](examples/) | Sample code, meant to be copied into your own project |

## Earlier releases

The SDKs and the MCP server up to version 0.1.0 were released under the MIT License, and those
releases stay under it. Later releases are under the Apache License 2.0.

## Contributions

A contribution to an open directory is made under that directory's licence (Apache License 2.0,
section 5). A contribution to any other part of the repository needs a written agreement with
Levyrail first.
