// A fake Bluesky for the verification tests (docs/connectors/bluesky.md §9): the author's PDS record
// and the AppView's view of the same post, in memory. It records every request as the real port
// would send it (public `GET`s only, to the PDS and to the AppView) and answers like the port: a post
// as its URI, the two `cid`s, the SHA-256 of `record.text` and the AppView's `indexedAt`. The text
// never leaves the port, and no write method exists here.
import { createHash } from "node:crypto";
import type { BlueskyPostObject, BlueskyReadRequest, ConnectorRead } from "../../src/index.js";

export interface FakeBlueskyPost {
  uri: string;
  cid: string;
  text: string;
  /** What the AppView returns; omitted or null: it has not indexed the post. */
  appview?: { cid: string; indexedAt: string } | null;
}

export type FakeBlueskyMode = "ok" | "unavailable" | "no_credential";

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

export interface FakeBlueskyRequest {
  method: string;
  host: string;
  path: string;
}

export function fakeBluesky(posts: FakeBlueskyPost[] = []) {
  const calls: FakeBlueskyRequest[] = [];
  const state = { mode: "ok" as FakeBlueskyMode };
  const port =
    (context: { token_issued_at: string; reported_object_id: string | null }) =>
    (req: BlueskyReadRequest): Promise<ConnectorRead<BlueskyPostObject>> => {
      if (state.mode === "no_credential")
        return Promise.resolve({ result: "unavailable", code: "no_credential" });
      if (state.mode === "unavailable")
        return Promise.resolve({ result: "unavailable", code: "provider_unavailable" });
      const uri = context.reported_object_id;
      if (uri === null || !uri.startsWith(`at://${req.params.did}/`))
        return Promise.resolve({ result: "ok", context, objects: [], truncated: false });
      calls.push({
        method: "GET",
        host: "pds.example",
        path: `/xrpc/com.atproto.repo.getRecord?uri=${uri}`,
      });
      calls.push({
        method: "GET",
        host: "public.api.bsky.app",
        path: `/xrpc/app.bsky.feed.getPosts?uris=${uri}`,
      });
      const objects: BlueskyPostObject[] = posts
        .filter((x) => x.uri === uri)
        .map((x) => ({
          uri: x.uri,
          pds_cid: x.cid,
          appview_cid: x.appview?.cid ?? null,
          text_sha256: sha256(x.text),
          indexed_at: x.appview?.indexedAt ?? null,
        }));
      return Promise.resolve({ result: "ok", context, objects, truncated: false });
    };
  return { posts, calls, state, port };
}
