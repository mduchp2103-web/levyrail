# Update a Notion page through Levyrail

An agent writes one text property of a Notion page with its **own** Notion integration. Levyrail
reads the page back with the **connected read-only** integration and shows the receipt as
`verified` only when the page holds the value that was proposed (see
[`notion.update_page`](../../docs/integrations/connectors.md)).

## Run it in 5 minutes

1. Connect Notion in the dashboard (Connectors → Connect Notion) and share the page with that integration.
2. Create a second, internal Notion integration with write access for the agent, and share the same page with it.
3. Set, in your own terminal only (never in a chat or a file in the repository):
   `LEVYRAIL_API_KEY` (an agent key), `NOTION_TOKEN` (the internal integration's secret), `NOTION_PAGE_ID` (the page's 32-character id). Optional: `NOTION_PROPERTY` (default `Status`, a text property of the page), `NOTION_PROPERTY_TYPE` (`rich_text`, the default, or `title`), `NOTION_VALUE`, `LEVYRAIL_NOTION_ACCOUNT` (the connected account, when there is more than one).
   The policy for `notion.update_page` must require a person's approval.
4. Run `pnpm exec tsx examples/notion-agent/run.js`, open the printed link, check the page and the value, and approve.

The Notion token goes only to `api.notion.com`. The script sends one write; a failed or uncertain
write is reported as unknown, with no second attempt. The receipt is verified only after Levyrail
stores evidence from the separate read. Two updates of one page within the same minute end
`object_reused` for the second: send them a minute apart.

[MIT](../LICENSE)
