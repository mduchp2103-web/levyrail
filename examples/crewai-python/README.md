# CrewAI and Levyrail

## Run it in 5 minutes

1. From the repository root, create a Python 3.12 virtual environment and activate it. Run `pip install -e sdks/python crewai`. The Levyrail SDK distribution name is `levyrail` on PyPI.
2. Export `LEVYRAIL_API_KEY` and `OPENAI_API_KEY` in the shell. Set `LEVYRAIL_BASE_URL` for your Levyrail origin and optionally `OPENAI_MODEL`.
3. Run `python examples/crewai-python/run.py`. The CrewAI tool submits a proposal. If review is required, a person approves its snapshot: the script prints the dashboard link for the real API and, for any other `LEVYRAIL_BASE_URL`, the call that approves it; keep that window open, the script waits 3 minutes. The driver waits for permission, does a local no-op, then reports and reads the receipt.

See the [API quickstart](../../docs/integrations/quickstart.md) for the action lifecycle. The CrewAI tool receives neither the execution token nor a human key.

[MIT](../LICENSE)
