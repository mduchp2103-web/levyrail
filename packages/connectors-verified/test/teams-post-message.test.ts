// docs/connectors/teams-post-message.md §1, §4, §9 and ADR-030: `teams.post_message`. Pure; the read
// is one `GET` of one message, served by a fake port that records every request.
import { createHash } from "node:crypto";
import {
  ACTION_SNAPSHOT_SCHEMA,
  AdapterPayloadError,
  canonicalPayload,
} from "@levyrail/actions-core";
import { describe, expect, it } from "vitest";
import {
  CONNECTOR_READ_PORT,
  TEAMS_POST_MESSAGE_ERROR_CODES,
  judgeTeamsMessage,
  teamsPostMessageAdapter as adapter,
} from "../src/index.js";
import { fakeTeams, type FakeTeamsMessage } from "./support/fake-teams.js";

const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const TEAM_A = "fbe2bf47-16c8-47cf-b4a5-4b9b187c508b";
const TEAM_B = "0a1b2c3d-1111-4222-8333-444455556666";
const CHAN_A = "19:4a95f7d8db4c4e7fae857bcebe0623e6@thread.tacv2";
const CHAN_B = "19:ffffffffffffffffffffffffffffffff@thread.tacv2";
const SENDER = "8ea0e38b-efb3-4757-924a-5f94061cf8c2";
const OTHER = "11111111-2222-4333-8444-555555555555";
const MSG = "1614618259349";
const TEXT = "CANARY-TEXT The weekly report is out";
const ok = {
  team_id: TEAM_A,
  channel_id: CHAN_A,
  body_type: "text",
  text_sha256: sha(TEXT),
  sender_id: SENDER,
  summary: "Weekly report announced",
};
const TOKEN = "2026-12-17T10:00:00.000Z";
const AFTER = "2026-12-17T10:00:07.000Z";
const params = {
  provider: "teams" as const,
  team_id: TEAM_A,
  channel_id: CHAN_A,
  body_type: "text" as const,
  text_sha256: sha(TEXT),
  sender_id: SENDER,
};
const prepare = (payload: unknown) => adapter.prepare(canonicalPayload(payload));
const refused = (payload: unknown): string => {
  try {
    prepare(payload);
  } catch (e) {
    if (e instanceof AdapterPayloadError) return `${e.code} ${e.path}`;
    throw e;
  }
  throw new Error("expected a refusal, but the payload was accepted");
};
const msg = (over: Partial<FakeTeamsMessage> = {}): FakeTeamsMessage => ({
  id: MSG,
  team_id: TEAM_A,
  channel_id: CHAN_A,
  content: TEXT,
  created_at: AFTER,
  from_id: SENDER,
  ...over,
});
const judge = async (
  messages: FakeTeamsMessage[],
  opts: {
    reported?: string | null;
    token?: string;
    allowed?: string[];
    mode?: "ok" | "unavailable" | "forbidden";
  } = {},
) => {
  const fake = fakeTeams(opts.allowed ?? [TEAM_A], messages);
  fake.state.mode = opts.mode ?? "ok";
  const reported = opts.reported === undefined ? MSG : opts.reported;
  const read = await fake.port({
    token_issued_at: opts.token ?? TOKEN,
    reported_object_id: reported,
  })({
    provider: "teams",
    operation: "channel_message",
    params,
    action_id: "a1",
  });
  return { fake, out: judgeTeamsMessage(params, read) };
};
type Out = { evidence: { readonly [key: string]: string | null } };
const err = (o: Out) => o.evidence.error ?? null;
const failed = (o: Out) => o.evidence.failed ?? null;

describe("teams.post_message prepare", () => {
  it("accepts the payload, lower-cases the GUIDs and names schema and target", () => {
    expect(
      prepare({ ...ok, team_id: TEAM_A.toUpperCase(), sender_id: SENDER.toUpperCase() }),
    ).toEqual({
      payload_schema: "levyrail.teams_post_message.v1",
      payload: ok,
      target: {
        host: "graph.microsoft.com",
        url: `https://graph.microsoft.com/v1.0/teams/${TEAM_A}/channels/${CHAN_A}/messages`,
      },
    });
    const acct = "11111111-1111-4111-8111-111111111111";
    expect(prepare({ ...ok, account: acct }).payload).toMatchObject({ account: acct });
  });

  it("refuses with a code of the closed list, at the path", () => {
    expect(refused({ ...ok, text: "hello" })).toBe("unknown_field $.text");
    for (const k of ["team_id", "channel_id", "body_type", "text_sha256", "sender_id", "summary"])
      expect(refused(Object.fromEntries(Object.entries(ok).filter(([x]) => x !== k)))).toBe(
        `missing_field $.${k}`,
      );
    expect(refused({ ...ok, account: "acct_1" })).toBe("invalid_account $.account");
    expect(refused({ ...ok, team_id: "engineering" })).toBe("invalid_team $.team_id");
    expect(refused({ ...ok, sender_id: "alice@example.com" })).toBe("invalid_sender $.sender_id");
    for (const bad of ["general", "19:abc", `${CHAN_A}/x`, "19:a b@thread.tacv2", 5])
      expect(refused({ ...ok, channel_id: bad })).toBe("invalid_channel $.channel_id");
    for (const bad of ["markdown", "", "TEXT", 5])
      expect(refused({ ...ok, body_type: bad })).toBe("invalid_body_type $.body_type");
    expect(prepare({ ...ok, body_type: "html" })).toBeDefined();
    expect(TEAMS_POST_MESSAGE_ERROR_CODES).toContain("invalid_sender");
  });

  it("refuses a bad hash, the hash of the empty text and a bad summary", () => {
    for (const bad of ["abc", sha("x").toUpperCase(), sha(""), 5])
      expect(refused({ ...ok, text_sha256: bad })).toBe("invalid_text_hash $.text_sha256");
    for (const bad of ["", "   ", "x".repeat(201), "a\nb", 5])
      expect(refused({ ...ok, summary: bad })).toBe("invalid_summary $.summary");
  });
});

describe("judgeTeamsMessage (spec §4)", () => {
  it("passes a message of this channel, by the approved sender, after the token, with the approved text", async () => {
    const { out, fake } = await judge([msg()]);
    expect(out.result).toBe("pass");
    expect(out.evidence).toMatchObject({
      provider: "teams",
      verdict: "pass",
      object_id: `${CHAN_A}/${MSG}`,
      posted_at: AFTER,
      matched_by: "reported",
    });
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls.every((c) => c.method === "GET" && c.host === "graph.microsoft.com")).toBe(
      true,
    );
    expect(JSON.stringify(out.evidence)).not.toContain("CANARY");
  });

  it("a team that is not the account's is account_mismatch and nothing is sent", async () => {
    const { out, fake } = await judge([msg()], { allowed: [TEAM_B] });
    expect(err(out)).toBe("account_mismatch");
    expect(fake.calls).toEqual([]);
  });

  it("no reported id is unknown; a missing message is not found, never a fail; the statuses map", async () => {
    expect(err((await judge([msg()], { reported: null })).out)).toBe("reported_missing");
    const gone = (await judge([])).out;
    expect(gone.result).toBe("unknown");
    expect(err(gone)).toBe("item_not_found");
    expect(err((await judge([msg()], { mode: "forbidden" })).out)).toBe("scope_missing");
    expect(err((await judge([msg()], { mode: "unavailable" })).out)).toBe("provider_unavailable");
  });

  it("another channel or team, or a reply, is wrong_parent; an event is invalid_plan", async () => {
    expect(failed((await judge([msg({ channel_id: CHAN_B })])).out)).toBe("wrong_parent");
    expect(failed((await judge([msg({ team_id: TEAM_B })])).out)).toBe("wrong_parent");
    expect(failed((await judge([msg({ reply_to_id: "1614618000000" })])).out)).toBe("wrong_parent");
    const ev = (await judge([msg({ message_type: "systemEventMessage" })])).out;
    expect(ev.result).toBe("unknown");
    expect(err(ev)).toBe("invalid_plan");
  });

  it("createdDateTime decides, by the second", async () => {
    const before = (await judge([msg({ created_at: "2026-12-17T09:59:00.000Z" })])).out;
    expect(before.result).toBe("fail");
    expect(failed(before)).toBe("object_older_than_token");
    const same = (
      await judge([msg({ created_at: "2026-12-17T10:00:00.400Z" })], {
        token: "2026-12-17T10:00:00.700Z",
      })
    ).out;
    expect(same.result).toBe("unknown");
    expect(err(same)).toBe("same_second_as_token");
    expect(err((await judge([msg({ created_at: "yesterday" })])).out)).toBe("malformed");
  });

  it("another sender is an author mismatch (case-insensitive); no sender is malformed", async () => {
    const other = (await judge([msg({ from_id: OTHER })])).out;
    expect(other.result).toBe("fail");
    expect(failed(other)).toBe("author");
    expect((await judge([msg({ from_id: SENDER.toUpperCase() })])).out.result).toBe("pass");
    expect(err((await judge([msg({ from_id: null })])).out)).toBe("malformed");
  });

  it("a deleted message, another text, another body type, or an edit is a text mismatch", async () => {
    for (const over of [
      { deleted_at: "2026-12-17T10:05:00.000Z" },
      { content: "something else" },
      { body_type: "html" },
      { last_edited_at: "2026-12-17T10:06:00.000Z" },
    ]) {
      const out = (await judge([msg(over)])).out;
      expect(out.result).toBe("fail");
      expect(failed(out)).toBe("text");
      expect(JSON.stringify(out.evidence)).not.toContain("something else");
    }
  });

  it("an empty content proves nothing: malformed, never a mismatch or a pass", async () => {
    const out = (await judge([msg({ content: "" })])).out;
    expect(out.result).toBe("unknown");
    expect(err(out)).toBe("malformed");
  });

  it("a plan of another provider is invalid_plan", async () => {
    const fake = fakeTeams([TEAM_A], [msg()]);
    const read = await fake.port({ token_issued_at: TOKEN, reported_object_id: MSG })({
      provider: "teams",
      operation: "channel_message",
      params,
      action_id: "a1",
    });
    expect(err(judgeTeamsMessage({ provider: "stripe" }, read))).toBe("invalid_plan");
  });
});

describe("observe_result and the plan", () => {
  const snapshot = {
    schema: ACTION_SNAPSHOT_SCHEMA,
    payload_schema: "levyrail.teams_post_message.v1",
    payload: ok,
  } as never;
  it("plans one connector_read with the ids, the body type and the hash only", () => {
    const [planned] = adapter.verification_plan(snapshot);
    expect(planned?.params).toEqual(params);
    expect(
      adapter.verification_plan({ ...(snapshot as object), payload_schema: "x" } as never),
    ).toEqual([]);
  });
  it("leaves UNKNOWN only on a pass; no port or no plan is inconclusive", async () => {
    const fake = fakeTeams([TEAM_A], [msg()]);
    const ctx = {
      snapshot,
      action_id: "a1",
      ports: {
        [CONNECTOR_READ_PORT]: fake.port({ token_issued_at: TOKEN, reported_object_id: MSG }),
      },
    } as never;
    expect(await adapter.observe_result?.(ctx)).toMatchObject({
      kind: "present",
      external_action_id: `${CHAN_A}/${MSG}`,
    });
    expect(
      await adapter.observe_result?.({ snapshot, action_id: "a1", ports: {} } as never),
    ).toEqual({
      kind: "inconclusive",
      code: "no_port",
    });
  });
});
