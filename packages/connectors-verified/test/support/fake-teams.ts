// A fake Microsoft Graph for the verification tests (docs/connectors/teams-post-message.md §9): the
// allowed teams of an account and the channel messages in memory. It records every request as the
// real port would send it (one `GET` of a message, after the team is checked against the list, so a
// team that is not the account's records nothing) and answers like the port: a message as ids,
// times, the sender, the body type and the SHA-256 of `body.content`. No text leaves it, and no
// write method exists here.
import { createHash } from "node:crypto";
import type { ConnectorRead, TeamsMessageObject, TeamsReadRequest } from "../../src/index.js";

export interface FakeTeamsMessage {
  id: string;
  team_id: string;
  channel_id: string;
  content: string;
  body_type?: string;
  created_at: string;
  message_type?: string;
  reply_to_id?: string | null;
  last_edited_at?: string | null;
  deleted_at?: string | null;
  from_id?: string | null;
}

export type FakeTeamsMode = "ok" | "unavailable" | "no_credential" | "forbidden";

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

export interface FakeTeamsRequest {
  method: string;
  host: string;
  path: string;
}

export function fakeTeams(allowedTeams: string[], messages: FakeTeamsMessage[] = []) {
  const calls: FakeTeamsRequest[] = [];
  const state = { mode: "ok" as FakeTeamsMode };
  const port =
    (context: { token_issued_at: string; reported_object_id: string | null }) =>
    (req: TeamsReadRequest): Promise<ConnectorRead<TeamsMessageObject>> => {
      if (state.mode === "no_credential")
        return Promise.resolve({ result: "unavailable", code: "no_credential" });
      if (state.mode === "unavailable")
        return Promise.resolve({ result: "unavailable", code: "provider_unavailable" });
      const { team_id, channel_id } = req.params;
      // 1. the team is the account's, before any call
      if (!allowedTeams.includes(team_id))
        return Promise.resolve({ result: "unavailable", code: "account_mismatch" });
      if (context.reported_object_id === null)
        return Promise.resolve({ result: "ok", context, objects: [], truncated: false });
      calls.push({
        method: "GET",
        host: "graph.microsoft.com",
        path: `/v1.0/teams/${team_id}/channels/${channel_id}/messages/${context.reported_object_id}`,
      });
      if (state.mode === "forbidden")
        return Promise.resolve({ result: "unavailable", code: "scope_missing" });
      const objects: TeamsMessageObject[] = messages
        .filter((m) => m.id === context.reported_object_id)
        .map((m) => ({
          id: m.id,
          team_id: m.team_id,
          channel_id: m.channel_id,
          message_type: m.message_type ?? "message",
          reply_to_id: m.reply_to_id ?? null,
          created_at: m.created_at,
          last_edited_at: m.last_edited_at ?? null,
          deleted_at: m.deleted_at ?? null,
          from_id: m.from_id === undefined ? null : m.from_id,
          body_type: m.body_type ?? "text",
          content_sha256: sha256(m.content),
        }));
      return Promise.resolve({ result: "ok", context, objects, truncated: false });
    };
  return { allowedTeams, messages, calls, state, port };
}
