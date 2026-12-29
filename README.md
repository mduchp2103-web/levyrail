# Levyrail

**Get a receipt of what your AI agents did, and approve what matters before they act. What they did is verified where Levyrail can read the result back.**

Levyrail is a control layer for AI agents. An agent proposes an action (publish a post, call a paid
API, issue a refund). Your policy decides, and a person approves the exact version when needed. The
agent does the work itself and reports. Levyrail then reads the result back from the source where it
can, and every action ends in one receipt: who asked, who approved, what happened, what was checked,
and what it cost.

- Website: [levyrail.com](https://levyrail.com) · [How it works](https://levyrail.com/how-it-works) ·
  [Docs](https://levyrail.com/docs) · [FAQ](https://levyrail.com/faq)
- Status: **pre-launch.** Levyrail launches in January 2027, free during launch with a daily action
  limit. [Get early access](https://levyrail.com/early-access).

## What a receipt says

| Label           | Meaning                                                                    |
| --------------- | -------------------------------------------------------------------------- |
| `VERIFIED`      | Levyrail made its own read of the result at the source and stored it.      |
| `SELF-REPORTED` | What the agent said. Levyrail could not check it.                          |
| `UNKNOWN`       | Not clear yet. Levyrail never guesses that it failed; a person reviews it. |

In beta, Levyrail can check a Notion page through a read-only connection you set up, a public web
page such as a published post, and a web check you declare. Everything else is self-reported. A success reply from the agent never counts as verified.

## Connect an agent

Your agent talks to the Levyrail API at `https://api.levyrail.com/v1` with an agent key from the
dashboard. Three ways in:

- **REST API.** Any agent that can make an HTTP call. Start with the
  [quickstart](docs/integrations/quickstart.md) (`curl`, from proposal to receipt).
- **MCP server.** Seven tools for an MCP client: `propose_action`, `check_budget`, `get_receipt`,
  `report_result`, `undo_action` (proposes the undo of an action that succeeded; a person must
  approve it), and `get_action` and `list_actions`, which only read. Three more tools work when they are switched on: `verify` and `get_verification` check results; `get_confirmations` reads your client's confirmations of a receipt. None of them
  approves: a person does. See
  [docs/integrations/mcp-server.md](docs/integrations/mcp-server.md).
- **Python SDK.** Typed calls, standard library only, Python 3.10 or later. Not on PyPI yet; until
  launch, use it from this repository: [sdks/python](sdks/python).

Templates for LangChain, Make and Zapier are in [templates](templates); they are not tested inside
those tools yet. An n8n node is in [integrations/n8n](integrations/n8n); it is not published yet; it has run in a local n8n
against a stand-in for the API, not against the live service.

## Run it locally

You need Node.js 24 or later and pnpm 10.

```sh
pnpm install
pnpm lint && pnpm typecheck && pnpm test
```

Tests that need a real PostgreSQL run only when `DATABASE_URL` is set; without it they are skipped.
To try the API calls without a server, the contract mock prints a URL
and two keys:

```sh
pnpm exec tsx tests/contract/mock/cli.ts
```

## Repository map

| Path                                         | What it is                                                  |
| -------------------------------------------- | ----------------------------------------------------------- |
| `apps/api`                                   | The public API v1 (`apps/api/openapi.json` is the contract) |
| `apps/worker`                                | Background jobs: verification, recovery, chat messages      |
| `apps/web`                                   | The dashboard                                               |
| `packages/*`                                 | Shared code: database, contracts, money, connectors, SDK    |
| `sdks/python`                                | The Python SDK                                              |
| `infra/landing`                              | The website at levyrail.com                                 |
| [`docs/api-spec-v1.md`](docs/api-spec-v1.md) | The API specification                                       |
| [`docs/adr`](docs/adr)                       | Architecture decision records                               |

## Licence

Most of this repository is not open source: the root [`LICENSE`](LICENSE) applies. The SDKs
(TypeScript and Python) and the MCP server are open source under the Apache License 2.0, and
`examples/` is under MIT. [`LICENSING.md`](LICENSING.md) lists which directories are open.

## Who builds it

Levyrail was founded by Duc Do (Đỗ Minh Đức), based in Warsaw, Poland. Contact:
[dev@levyrail.com](mailto:dev@levyrail.com).

Levyrail does not hold customer funds and makes no tax, invoice or compliance claim.
