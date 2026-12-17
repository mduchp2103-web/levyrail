// docs/connectors/bluesky.md §1, §4, §9: `bluesky.publish_post`. Pure; the read is the author's PDS
// record and the AppView's view of it, served by a fake port that records every request.
import { createHash } from "node:crypto";
import {
  ACTION_SNAPSHOT_SCHEMA,
  AdapterPayloadError,
  canonicalPayload,
} from "@levyrail/actions-core";
import { describe, expect, it } from "vitest";
import {
  BLUESKY_PUBLISH_POST_ERROR_CODES,
  CONNECTOR_READ_PORT,
  blueskyPublishPostAdapter as adapter,
  judgeBlueskyPost,
} from "../src/index.js";
import { fakeBluesky } from "./support/fake-bluesky.js";

const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const DID_A = "did:plc:abcdefghijklmnopqrstuvwx";
const DID_B = "did:plc:zyxwvutsrqponmlkjihgfedc";
const URI_A = `at://${DID_A}/app.bsky.feed.post/3kabcdefghi2a`;
const TEXT = "CANARY-TEXT Our weekly report is out";
const ok = { did: DID_A, text_sha256: sha(TEXT), summary: "Weekly report announced" };
const TOKEN = "2026-12-17T10:00:00.000Z";
const AFTER = "2026-12-17T10:00:07.000Z";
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
const params = { provider: "bluesky" as const, did: DID_A, text_sha256: sha(TEXT) };
const judge = async (
  posts: Parameters<typeof fakeBluesky>[0],
  reported: string | null = URI_A,
  p: unknown = params,
) => {
  const fake = fakeBluesky(posts);
  const read = await fake.port({ token_issued_at: TOKEN, reported_object_id: reported })({
    provider: "bluesky",
    operation: "post",
    params: params,
    action_id: "a1",
  });
  return { fake, out: judgeBlueskyPost(p, read) };
};
const post = (over: Record<string, unknown> = {}) => ({
  uri: URI_A,
  cid: "bafyA",
  text: TEXT,
  appview: { cid: "bafyA", indexedAt: AFTER },
  ...over,
});
const err = (o: { evidence: { readonly [key: string]: string | null } }) =>
  o.evidence.error ?? null;
const failed = (o: { evidence: { readonly [key: string]: string | null } }) =>
  o.evidence.failed ?? null;

describe("bluesky.publish_post prepare", () => {
  it("accepts the payload and names schema and target", () => {
    expect(prepare(ok)).toEqual({
      payload_schema: "levyrail.bluesky_publish_post.v1",
      payload: ok,
      target: { host: "bsky.app", url: `https://bsky.app/profile/${DID_A}` },
    });
    const acct = "11111111-1111-4111-8111-111111111111";
    expect(prepare({ ...ok, account: acct }).payload).toMatchObject({ account: acct });
  });

  it("refuses with a code of the closed list, at the path", () => {
    expect(refused({ ...ok, text: "hello" })).toBe("unknown_field $.text");
    for (const k of ["did", "text_sha256", "summary"])
      expect(refused(Object.fromEntries(Object.entries(ok).filter(([x]) => x !== k)))).toBe(
        `missing_field $.${k}`,
      );
    expect(refused({ ...ok, account: "acct_1" })).toBe("invalid_account $.account");
    for (const bad of [
      "did:plc:short",
      "did:plc:ABCDEFGHIJKLMNOPQRSTUVWX",
      "did:web:example.com:user:alice",
      "did:key:z6Mk",
      "alice.bsky.social",
      "",
    ])
      expect(refused({ ...ok, did: bad })).toBe("invalid_did $.did");
    expect(prepare({ ...ok, did: "did:web:example.com" })).toBeDefined();
    expect(refused({ ...ok, did: 5 })).toBe("invalid_did $.did");
  });

  it("refuses a bad hash, the hash of the empty text and a bad summary", () => {
    for (const bad of ["abc", sha("x").toUpperCase(), sha(""), 5])
      expect(refused({ ...ok, text_sha256: bad })).toBe("invalid_text_hash $.text_sha256");
    for (const bad of ["", "   ", "x".repeat(201), "a\nb", 5])
      expect(refused({ ...ok, summary: bad })).toBe("invalid_summary $.summary");
    expect(BLUESKY_PUBLISH_POST_ERROR_CODES).toContain("invalid_did");
  });
});

describe("judgeBlueskyPost (spec §4)", () => {
  it("passes a post of this account, indexed after the token, with the approved text", async () => {
    const { out, fake } = await judge([post()]);
    expect(out.result).toBe("pass");
    expect(out.evidence).toMatchObject({
      provider: "bluesky",
      verdict: "pass",
      object_id: URI_A,
      posted_at: AFTER,
      matched_by: "reported",
    });
    expect(fake.calls.every((c) => c.method === "GET")).toBe(true);
    expect(JSON.stringify(out.evidence)).not.toContain("CANARY");
  });

  it("no reported id is unknown; a missing post, or one the AppView has not indexed, is not found", async () => {
    expect(err((await judge([post()], null)).out)).toBe("reported_missing");
    expect(err((await judge([])).out)).toBe("item_not_found");
    expect(err((await judge([post({ appview: null })])).out)).toBe("item_not_found");
  });

  it("another account's post is account_mismatch, with no read", async () => {
    const other = `at://${DID_B}/app.bsky.feed.post/3kzzzzzzzzz2a`;
    const { out, fake } = await judge([post({ uri: other })], other);
    expect(err(out)).toBe("account_mismatch");
    expect(fake.calls).toEqual([]);
    expect(err((await judge([post()], "https://bsky.app/x")).out)).toBe("invalid_plan");
    expect(err((await judge([post()], `at://${DID_A}/app.bsky.feed.like/3k`)).out)).toBe(
      "invalid_plan",
    );
  });

  it("different cids on the two sources are ambiguous, never a pass", async () => {
    const { out } = await judge([post({ appview: { cid: "bafyOTHER", indexedAt: AFTER } })]);
    expect(out.result).toBe("unknown");
    expect(err(out)).toBe("ambiguous");
  });

  it("the AppView's indexedAt decides the time, by the second, not the client's createdAt", async () => {
    const before = await judge([
      post({ appview: { cid: "bafyA", indexedAt: "2026-12-17T09:59:00.000Z" } }),
    ]);
    expect(before.out.result).toBe("fail");
    expect(failed(before.out)).toBe("object_older_than_token");
    const fake = fakeBluesky([
      post({ appview: { cid: "bafyA", indexedAt: "2026-12-17T10:00:00.400Z" } }),
    ]);
    const read = await fake.port({
      token_issued_at: "2026-12-17T10:00:00.700Z",
      reported_object_id: URI_A,
    })({
      provider: "bluesky",
      operation: "post",
      params,
      action_id: "a1",
    });
    const same = { out: judgeBlueskyPost(params, read) };
    expect(same.out.result).toBe("unknown");
    expect(err(same.out)).toBe("same_second_as_token");
    const bad = await judge([post({ appview: { cid: "bafyA", indexedAt: "yesterday" } })]);
    expect(err(bad.out)).toBe("malformed");
  });

  it("another text is a text mismatch", async () => {
    const { out } = await judge([post({ text: "something else" })]);
    expect(out.result).toBe("fail");
    expect(failed(out)).toBe("text");
    expect(JSON.stringify(out.evidence)).not.toContain("something else");
  });

  it("a port that cannot answer is unknown with its code, never a fail", async () => {
    const fake = fakeBluesky([post()]);
    fake.state.mode = "unavailable";
    const read = await fake.port({ token_issued_at: TOKEN, reported_object_id: URI_A })({
      provider: "bluesky",
      operation: "post",
      params,
      action_id: "a1",
    });
    const out = judgeBlueskyPost(params, read);
    expect(out.result).toBe("unknown");
    expect(err(out)).toBe("provider_unavailable");
    expect(err((await judge([post()], URI_A, { provider: "stripe" })).out)).toBe("invalid_plan");
  });
});

describe("observe_result and the plan", () => {
  const snapshot = {
    schema: ACTION_SNAPSHOT_SCHEMA,
    payload_schema: "levyrail.bluesky_publish_post.v1",
    payload: ok,
  } as never;
  it("plans one connector_read with the DID and the hash only", () => {
    const [planned] = adapter.verification_plan(snapshot);
    expect(planned?.params).toEqual(params);
    expect(
      adapter.verification_plan({ ...(snapshot as object), payload_schema: "x" } as never),
    ).toEqual([]);
  });
  it("leaves UNKNOWN only on a pass; no port or no plan is inconclusive", async () => {
    const fake = fakeBluesky([post()]);
    const ctx = {
      snapshot,
      action_id: "a1",
      ports: {
        [CONNECTOR_READ_PORT]: fake.port({ token_issued_at: TOKEN, reported_object_id: URI_A }),
      },
    } as never;
    expect(await adapter.observe_result?.(ctx)).toMatchObject({
      kind: "present",
      external_action_id: URI_A,
    });
    expect(
      await adapter.observe_result?.({ snapshot, action_id: "a1", ports: {} } as never),
    ).toEqual({
      kind: "inconclusive",
      code: "no_port",
    });
  });
});
