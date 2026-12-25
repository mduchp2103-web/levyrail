# Launch examples

Start with [OpenAI Agents SDK](openai-agents-python/), [Claude MCP](claude-mcp/), [CrewAI](crewai-python/), [TypeScript SDK](typescript-sdk/), [WordPress](wordpress-agent/) or [Notion](notion-agent/). Every sample reads its agent key from `LEVYRAIL_API_KEY`.

## Run locally with the contract mock

From the repository root, install the JavaScript dependencies and run the JavaScript examples (TypeScript SDK, WordPress, MCP and Notion) against the in-process contract mock. Each `examples/*.test.js` file is one run:

```sh
pnpm install --frozen-lockfile
pnpm exec vitest run examples/
```

**CI runs the first command above** (`pnpm exec vitest run examples/`) on every pull request that is not docs-only. **No CI job runs the Python tests below**: run them by hand before you change a Python example, and say so in the pull request.

To try an example yourself against the mock, start it as "Try it first on the contract mock" in [the quickstart](../docs/integrations/quickstart.md) says, and set `LEVYRAIL_BASE_URL` to the address it prints.

For the Python examples, first run `pnpm install --frozen-lockfile` as above. The tests start the contract mock from `node_modules`, and without it they stop with `FileNotFoundError … node_modules/.bin/tsx`. Then activate a Python 3.12 virtual environment and run:

```sh
pip install -e sdks/python pytest openai-agents crewai
python -m pytest -p no:cacheprovider examples/test_python_examples.py examples/test_python_workflow_hint.py examples/test_python_workflow_finish.py
```

Installed together, the two frameworks may not agree on the `openai` package, and `pip` then picks an older CrewAI than the one the [CrewAI page](crewai-python/) installs, without a warning. To test the CrewAI example with its current version, use a virtual environment without `openai-agents` and add `-k "not openai"` to the command.

The Python tests supply scripted tool inputs to the real framework wrappers. The tests use loopback for Levyrail, a fake WordPress write, and a separate human fixture key for approval. The verification worker and a live LLM are outside this smoke test.

[MIT](LICENSE)
