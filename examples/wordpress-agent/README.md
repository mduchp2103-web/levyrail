# Publish a WordPress draft through Levyrail

## Run it in 5 minutes

1. Use a disposable WordPress site you control with HTTPS, a draft post and an application password for its editor. Note the draft's post ID, its future public permalink and a distinctive text marker already in the draft.
2. Set `LEVYRAIL_API_KEY` and the WordPress environment variables in `.env.example`. The `http.request` action policy for this fixture must require a person's approval. Install the repository dependencies with `pnpm install --frozen-lockfile`.
3. Run `pnpm exec tsx examples/wordpress-agent/run.js`. Review the exact draft target at the printed link, then approve. The script **waits 3 minutes** for your approval, then stops: keep that window open. To copy the link, use your terminal's own copy shortcut (Cmd+C in the macOS Terminal, Ctrl+Shift+C in most Linux terminals): a plain Ctrl+C stops the script. The script asks for one token, sends one delegated WordPress publish request and reports the outcome. It refreshes the receipt briefly while Levyrail reads the public permalink for the configured marker.

The WordPress application password goes only to your configured WordPress origin. If you stop it with Ctrl+C, or the 3 minutes run out, nothing is written to WordPress: the script says so, and the action stays in the dashboard as pending until it expires (20 minutes after it was proposed), or as approved and not started if you had approved it. Nothing will run it; run the script again for a new one. One moment is different: right after you approve, the script asks Levyrail for permission to execute and the action is handed to it. If you stop it then, nothing is written to WordPress, but the action will read `UNKNOWN` in the dashboard when that permission runs out (ten minutes at most): settle it there, or run the script again for a new one. If the script says it is writing to WordPress, wait for it to finish. To be sure the script gets to say what it left when you press Ctrl+C, run `node_modules/.bin/tsx examples/wordpress-agent/run.js` instead of `pnpm exec`.

A failed or uncertain write is reported as unknown, with no second publish. The receipt is verified only after Levyrail stores evidence from the separate read. See the [API quickstart](../../docs/integrations/quickstart.md).

[MIT](../LICENSE)
