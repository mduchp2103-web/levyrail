# Launch examples

Start with [OpenAI Agents SDK](openai-agents-python/), [Claude MCP](claude-mcp/), [CrewAI](crewai-python/), [TypeScript SDK](typescript-sdk/), [WordPress](wordpress-agent/) or [Notion](notion-agent/). Every sample reads its agent key from `LEVYRAIL_API_KEY`.

## Run locally with the contract mock

From the repository root, install the JavaScript dependencies and run the TypeScript SDK, WordPress and MCP examples against the in-process contract mock:

```sh
pnpm install --frozen-lockfile
pnpm exec vitest run examples/examples.test.js
```

For the Python examples, activate a Python 3.12 virtual environment and run:

```sh
pip install -e sdks/python pytest openai-agents crewai
python -m pytest -p no:cacheprovider examples/test_python_examples.py
```

The Python tests supply scripted tool inputs to the real framework wrappers. The tests use loopback for Levyrail, a fake WordPress write, and a separate human fixture key for approval. The verification worker and a live LLM are outside this smoke test.

[MIT](LICENSE)
