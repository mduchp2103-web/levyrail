# TypeScript SDK

## Run it in 5 minutes

1. Install Node 24 and run `pnpm install --frozen-lockfile` at the repository root. This checkout uses the source of the `@levyrail/sdk` npm package.
2. Export `LEVYRAIL_API_KEY` from your environment and set `LEVYRAIL_BASE_URL` to your Levyrail origin. The dashboard issues the agent key.
3. Run `pnpm exec tsx examples/typescript-sdk/run.js`. If the proposal requires approval, a person reviews its snapshot at the printed dashboard link. The script waits, requests one execution token, does a local no-op, reports the outcome and prints the receipt link.

The JavaScript entry point has TypeScript type annotations through JSDoc. The token stays in the process. A no-op result is self-reported. See the [API quickstart](../../docs/integrations/quickstart.md) for deciding what to do if a call's outcome is unknown.

[MIT](../LICENSE)
