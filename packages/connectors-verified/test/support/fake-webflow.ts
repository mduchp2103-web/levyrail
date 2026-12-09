// A fake Webflow for the verification tests: live items in memory, and the `connector_read` port
// the worker will supply, built on it. Like the real port it reads only the collection and item the
// plan names (the live read), and returns only the fields the plan names, as plain kinds and strings
// (F1b §3.1). An item of another collection, or none, is a `404`: no object.
import type {
  ConnectorRead,
  NotionPropertyValue,
  WebflowItemObject,
  WebflowReadRequest,
} from "../../src/index.js";

export interface FakeWebflowItem {
  collection_id: string;
  id: string;
  last_published: string | null;
  is_draft?: boolean;
  is_archived?: boolean;
  fields: { [name: string]: NotionPropertyValue };
  /** A broken provider that answers another item's id under this path. */
  answer_id?: string;
}

export type FakeWebflowMode = "ok" | "unavailable" | "no_credential" | "truncated" | "two";

export function fakeWebflow(items: FakeWebflowItem[] = []) {
  const calls: { method: string; host: string; path: string; names: string[] }[] = [];
  const state = { mode: "ok" as FakeWebflowMode };
  const port =
    (context: { token_issued_at: string; reported_object_id: string | null }) =>
    (req: WebflowReadRequest): Promise<ConnectorRead<WebflowItemObject>> => {
      if (state.mode === "no_credential")
        return Promise.resolve({ result: "unavailable", code: "no_credential" });
      if (state.mode === "unavailable")
        return Promise.resolve({ result: "unavailable", code: "provider_unavailable" });
      const names = Object.keys(req.params.fields);
      const { collection, item } = req.params;
      calls.push({
        method: "GET",
        host: "api.webflow.com",
        path: `/v2/collections/${collection.id}/items/${item.id}/live`,
        names,
      });
      const found = items.find((i) => i.collection_id === collection.id && i.id === item.id);
      const one = (i: FakeWebflowItem): WebflowItemObject => ({
        id: i.answer_id ?? i.id,
        last_published: i.last_published,
        is_draft: i.is_draft ?? false,
        is_archived: i.is_archived ?? false,
        // Only what the plan named: the rest of the item is customer content.
        fields: Object.fromEntries(
          names.flatMap((n) => {
            const v = i.fields[n];
            return v === undefined ? [] : [[n, v]];
          }),
        ),
      });
      const objects = found === undefined ? [] : [one(found)];
      return Promise.resolve({
        result: "ok",
        context,
        objects: state.mode === "two" ? [...objects, ...objects] : objects,
        truncated: state.mode === "truncated",
      });
    };
  return { items, calls, state, port };
}
