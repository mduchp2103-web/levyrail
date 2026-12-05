// A fake Slack for the verification tests: channel history in memory, and the `connector_read`
// port the worker will supply (a mock until a developer account exists, spec §9 D5). Like the real
// port it returns a message as an id, a channel, the SHA-256 of its text and a time: the text itself
// never leaves the port.
import type { ConnectorRead, SlackMessageObject, SlackReadRequest } from "../../src/index.js";

export interface FakeSlackMessage {
  /** Slack's `ts`: seconds.microseconds, unique in the channel. */
  ts: string;
  channel: string;
  text_sha256: string;
  /** RFC 3339 of `ts`. */
  posted_at: string;
}

export type FakeSlackMode = "ok" | "unavailable" | "no_credential" | "truncated";

export function fakeSlack(messages: FakeSlackMessage[] = []) {
  const calls: { method: string; host: string; channel: string }[] = [];
  const state = { mode: "ok" as FakeSlackMode };
  const port =
    (context: { token_issued_at: string; reported_object_id: string | null }) =>
    (req: SlackReadRequest): Promise<ConnectorRead<SlackMessageObject>> => {
      if (state.mode === "no_credential")
        return Promise.resolve({ result: "unavailable", code: "no_credential" });
      if (state.mode === "unavailable")
        return Promise.resolve({ result: "unavailable", code: "provider_unavailable" });
      calls.push({ method: "GET", host: "slack.com", channel: req.params.channel });
      const objects: SlackMessageObject[] = messages
        .filter((m) => m.channel === req.params.channel)
        .map((m) => ({
          id: `${m.channel}:${m.ts}`,
          channel: m.channel,
          text_sha256: m.text_sha256,
          posted_at: m.posted_at,
        }));
      return Promise.resolve({
        result: "ok",
        context,
        objects,
        truncated: state.mode === "truncated",
      });
    };
  return { messages, calls, state, port };
}
