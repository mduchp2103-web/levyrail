# OpenAI Agents SDK and Levyrail

## Run it in 5 minutes

1. From the repository root, create a Python 3.12 virtual environment and activate it. Run `pip install -e sdks/python openai-agents`. The SDK distribution name is `levyrail` on PyPI.
2. Export `LEVYRAIL_API_KEY` and `OPENAI_API_KEY` in the shell. Set `LEVYRAIL_BASE_URL` for your Levyrail origin and optionally `OPENAI_MODEL`.
3. Run `python examples/openai-agents-python/run.py`. The model proposes one demo task. If the policy asks for review, a person approves it: the script prints the dashboard link for the real API and, for any other `LEVYRAIL_BASE_URL`, the call that approves it; keep that window open, the script waits 3 minutes. The Python SDK then gets a token, records a local no-op and prints its receipt.

The model sees the proposal and decision. The driver owns the execution token, and the dashboard is the human approval step. See the [API quickstart](../../docs/integrations/quickstart.md).

[MIT](../LICENSE)
