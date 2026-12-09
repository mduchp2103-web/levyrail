# Publish a WordPress draft through Levyrail

## Run it in 5 minutes

1. Use a disposable WordPress site you control with HTTPS, a draft post and an application password for its editor. Note the draft's post ID, its future public permalink and a distinctive text marker already in the draft.
2. Set `LEVYRAIL_API_KEY` and the WordPress environment variables in `.env.example`. The `http.request` action policy for this fixture must require a person's approval. Install the repository dependencies with `pnpm install --frozen-lockfile`.
3. Run `pnpm exec tsx examples/wordpress-agent/run.js`. Review the exact draft target at the printed link, then approve. The script asks for one token, sends one delegated WordPress publish request and reports the outcome. It refreshes the receipt briefly while Levyrail reads the public permalink for the configured marker.

The WordPress application password goes only to your configured WordPress origin. A failed or uncertain write is reported as unknown, with no second publish. The receipt is verified only after Levyrail stores evidence from the separate read. See the [API quickstart](../../docs/integrations/quickstart.md).

[MIT](../LICENSE)
