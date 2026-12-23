# Update a Notion page through Levyrail

An agent writes one text property of a Notion page with its **own** Notion integration. Levyrail
reads the page back with the **connected read-only** integration and shows the receipt as
`verified` only when the page holds the value that was proposed (see
[`notion.update_page`](../../docs/integrations/connectors.md)).

## Run it in 5 minutes

1. Connect Notion in the dashboard (Connectors → Connect Notion) and share the page with that integration.
2. Create a second, internal Notion integration with write access for the agent, and share the same page with it.
3. **The property.** The page needs a property of type **Text** (a property that holds plain text), added with "+ Add a property". Notion's **Status** type is a different thing: it holds a choice, not text, so a text write to it does not work. Name the Text property whatever you like and give the name in `NOTION_PROPERTY`; if you leave it out, the script writes the property named `Status`, so that name only works for a property of type Text. (`NOTION_PROPERTY_TYPE` is `rich_text`, the default, which is Notion's "Text", or `title`, for the page's title.)
4. **The page id.** It is the 32 letters and digits at the end of the page's address, without the page's title: `https://www.notion.so/My-page-`**`59833787…20768a5`**. Two cases that go wrong:
   - **The page opens at the side** (a row of a database, opened "side peek"): the address is `https://www.notion.so/<database id>?v=<view id>&p=<page id>&pm=s`. The page is the one after `&p=`; the first id is the database's. Choose "Open as full page" and the id is at the end of the address, as above.
   - **A copied page link** may end in `?pvs=…`: leave that part off.
5. Set, in your own terminal only (never in a chat or a file in the repository):
   `LEVYRAIL_API_KEY` (an agent key), `NOTION_TOKEN` (the internal integration's secret), `NOTION_PAGE_ID` (the page's 32-character id), `NOTION_PROPERTY` (the name of your Text property). Optional: `NOTION_PROPERTY_TYPE`, `NOTION_VALUE`, `LEVYRAIL_NOTION_ACCOUNT` (the connected account, when there is more than one).
   The policy for `notion.update_page` must require a person's approval.
6. Run `pnpm exec tsx examples/notion-agent/run.js`. It prints a link and **waits 3 minutes** for your approval, then stops: keep that window open. To open the link, click it or copy it with your terminal's own copy shortcut (Cmd+C in the macOS Terminal, Ctrl+Shift+C in most Linux terminals): a plain Ctrl+C stops the script. Check the page and the value, and approve in the dashboard.

If you stop it with Ctrl+C, or the 3 minutes run out, nothing is written to Notion: the script says so, and the action stays in the dashboard as pending until it expires (20 minutes after it was proposed), or as approved and not started if you had approved it. Nothing will run it. Run the script again for a new one.

One moment is different: right after you approve, the script asks Levyrail for permission to execute and the action is handed to it. If you stop it then, nothing is written to Notion, but the action will read `UNKNOWN` in the dashboard when that permission runs out (ten minutes at most). Settle it there, or run the script again for a new one. If the script says it is writing to Notion, wait for it to finish. With `pnpm exec`, Ctrl+C also reaches `pnpm`, which may end the command before the script has finished; to be sure the script gets to say what it left, run `node_modules/.bin/tsx examples/notion-agent/run.js` instead. If the command ended while the script was writing, check the page in Notion and the action in the dashboard before you run it again.

The Notion token goes only to `api.notion.com`. The script sends one write; a failed or uncertain
write is reported as unknown, with no second attempt. The receipt is verified only after Levyrail
stores evidence from the separate read. Two updates of one page within the same minute end
`object_reused` for the second: send them a minute apart.

[MIT](../LICENSE)
