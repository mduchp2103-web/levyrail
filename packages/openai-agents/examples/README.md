# Make a Notion page, and let Levyrail check it

[`notion-page.ts`](notion-page.ts) is one run with the OpenAI Agents SDK. The agent makes a Notion
page with its own tool and its own Notion token. `@levyrail/openai-agents` then has Levyrail read the
page at the source, and the run ends as done only when the answer is `VERIFIED`. Any other answer
ends it with `LevyrailGateError`, whatever the model says, and the script exits with code 1.

## Run it against the mock (no account, no real key, no network)

From the repository root, with Node.js 24 and pnpm 10:

```sh
pnpm install --frozen-lockfile
pnpm exec tsx tests/contract/mock/cli.ts      # leave it running

# in a second terminal, with the address and the agent key it printed
export LEVYRAIL_BASE_URL=http://127.0.0.1:PORT
export LEVYRAIL_API_KEY=lr_test_agent001_...
pnpm exec tsx packages/openai-agents/examples/notion-page.ts                 # passes
pnpm exec tsx packages/openai-agents/examples/notion-page.ts --wrong-title   # the gate fails: MISMATCH
```

**This is not a verification.** The mock reads no source: its verdict is a rule on the page's id, and
the fake Notion ([`fakes.ts`](fakes.ts)) picks an id that gets the verdict you asked for. It shows how
a pass and a failure look in your code, and nothing about a real page.

## Run it with your own key

1. In Levyrail, connect Notion (Connectors → Connect Notion) and share a parent page with that
   read-only integration.
2. In Notion, make a second, internal integration that may insert content, for the agent. Share the
   same parent page with it.
3. Set these in your own terminal, never in a file of the repository. Unset `LEVYRAIL_BASE_URL`: with
   the mock's address the script uses the fake Notion.

| Variable                  | What it is                                                                                                                                                                                  |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LEVYRAIL_API_KEY`        | your agent key. A sandbox key does not work: the page is made, then its check is refused and the gate fails                                                                                 |
| `NOTION_TOKEN`            | the agent's integration secret. It goes only to `api.notion.com`                                                                                                                            |
| `NOTION_PARENT_PAGE_ID`   | the 32 characters at the end of the parent page's address                                                                                                                                   |
| `NOTION_TITLE`            | optional: the page's title                                                                                                                                                                  |
| `LEVYRAIL_NOTION_ACCOUNT` | optional: the connector account, if your org has more than one for Notion                                                                                                                   |
| `OPENAI_MODEL`            | optional: a real model, by its name, with your `OPENAI_API_KEY`. First install its client: `pnpm --filter @levyrail/openai-agents add -D @openai/agents@0.25.0` (do not commit that change) |

Then run `pnpm exec tsx packages/openai-agents/examples/notion-page.ts`. Without `OPENAI_MODEL` a
scripted model runs: it costs nothing, and the page and its check are still real. Each check counts
on your org's quota, and a gate that does not pass checks again (up to three in all).

## What a pass says, and what it does not

- **It says** that Levyrail found the page in Notion, with the parent you set and the title the tool
  was given, and not made earlier than about a minute before the call.
- **It does not say** that the model gave the tool the title you wanted, that the page has any other
  content, or that the agent did the rest of its task.
- **After a failure the page may still exist.** The script sends one create and never repeats it, also
  when Notion does not answer. Look in Notion before you run it again.
- **`tool_failed`** means that Notion refused the create or did not answer, or that the model asked for
  a second page, which the script refuses. Check the token, and that the parent page is shared with the
  agent's integration.
