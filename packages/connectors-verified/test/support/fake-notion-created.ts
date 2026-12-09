// A fake Notion for `notion.create_page` (F1c): pages in memory and the port the worker will supply.
// Like the real port it reads only the page id the agent reported (GET only, recorded), and
// returns the title and only the properties the plan names.
import type {
  ConnectorRead,
  NotionCreatedPageObject,
  NotionCreatedPageReadRequest,
  NotionPropertyValue,
} from "../../src/index.js";

export interface FakeCreatedPage {
  id: string;
  parent: { kind: "page" | "database"; id: string };
  created_time: string;
  archived?: boolean;
  in_trash?: boolean;
  title: string;
  properties?: { [name: string]: NotionPropertyValue };
}

export type FakeMode = "ok" | "unavailable" | "no_credential" | "truncated" | "twice";

export function fakeNotionCreated(pages: FakeCreatedPage[] = []) {
  const calls: { method: string; host: string; path: string }[] = [];
  const state = { mode: "ok" as FakeMode };
  const port =
    (context: { token_issued_at: string; reported_object_id: string | null }) =>
    (req: NotionCreatedPageReadRequest): Promise<ConnectorRead<NotionCreatedPageObject>> => {
      if (state.mode === "no_credential")
        return Promise.resolve({ result: "unavailable", code: "no_credential" });
      if (state.mode === "unavailable")
        return Promise.resolve({ result: "unavailable", code: "provider_unavailable" });
      const id = context.reported_object_id;
      if (id === null)
        return Promise.resolve({ result: "ok", context, objects: [], truncated: false });
      calls.push({ method: "GET", host: "api.notion.com", path: `/v1/pages/${id}` });
      const want = id.toLowerCase().replace(/-/g, "");
      const page = pages.find((p) => p.id.replace(/-/g, "") === want);
      const names = Object.keys(req.params.properties);
      const objects: NotionCreatedPageObject[] =
        page === undefined
          ? []
          : [
              {
                id: page.id,
                parent: page.parent,
                created_time: page.created_time,
                archived: page.archived ?? false,
                in_trash: page.in_trash ?? false,
                title: page.title,
                properties: Object.fromEntries(
                  names.flatMap((n) => {
                    const v = page.properties?.[n];
                    return v === undefined ? [] : [[n, v]];
                  }),
                ),
              },
            ];
      return Promise.resolve({
        result: "ok",
        context,
        objects: state.mode === "twice" ? [...objects, ...objects] : objects,
        truncated: state.mode === "truncated",
      });
    };
  return { pages, calls, state, port };
}
