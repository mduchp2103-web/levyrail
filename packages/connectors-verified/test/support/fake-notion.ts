// A fake Notion for the verification tests: pages in memory, and the `connector_read` port the
// worker will supply, built on it. Like the real port it reads only the page the plan names, and
// returns only the properties the plan names, as plain kinds and decimal strings (spec §4a).
import type {
  ConnectorRead,
  NotionPageObject,
  NotionPropertyValue,
  NotionReadRequest,
} from "../../src/index.js";

export interface FakeNotionPage {
  id: string;
  /** RFC 3339, as Notion's `last_edited_time` (Notion rounds it to the minute). */
  last_edited_time: string;
  archived?: boolean;
  properties: { [name: string]: NotionPropertyValue };
}

export type FakeNotionMode = "ok" | "unavailable" | "no_credential" | "truncated";

export function fakeNotion(pages: FakeNotionPage[] = []) {
  const calls: { method: string; host: string; path: string; names: string[] }[] = [];
  const state = { mode: "ok" as FakeNotionMode };
  const port =
    (context: { token_issued_at: string; reported_object_id: string | null }) =>
    (req: NotionReadRequest): Promise<ConnectorRead<NotionPageObject>> => {
      if (state.mode === "no_credential")
        return Promise.resolve({ result: "unavailable", code: "no_credential" });
      if (state.mode === "unavailable")
        return Promise.resolve({ result: "unavailable", code: "provider_unavailable" });
      const names = Object.keys(req.params.properties);
      calls.push({
        method: "GET",
        host: "api.notion.com",
        path: `/v1/pages/${req.params.page.id}`,
        names,
      });
      const page = pages.find((p) => p.id === req.params.page.id);
      const objects: NotionPageObject[] =
        page === undefined
          ? []
          : [
              {
                id: page.id,
                last_edited_time: page.last_edited_time,
                archived: page.archived ?? false,
                // Only what the plan named: the rest of the page is customer content.
                properties: Object.fromEntries(
                  names.flatMap((n) => {
                    const v = page.properties[n];
                    return v === undefined ? [] : [[n, v]];
                  }),
                ),
              },
            ];
      return Promise.resolve({
        result: "ok",
        context,
        objects,
        truncated: state.mode === "truncated",
      });
    };
  return { pages, calls, state, port };
}
