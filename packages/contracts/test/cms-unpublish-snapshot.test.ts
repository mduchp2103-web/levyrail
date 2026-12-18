// ADR-020 §2.4, §3.1, §3.2: the undo snapshot of a published post. Its version is the original's
// evidence, its text is never part of it, and every field the approval binds changes the hash.
import { describe, expect, it } from "vitest";
import { CMS_UNPUBLISH_SCHEMA, cmsUnpublishSnapshot, jcsSha256 } from "../src/index.js";

const input = {
  org_id: "11111111-1111-4111-8111-111111111111",
  agent_id: "22222222-2222-4222-8222-222222222222",
  site_id: "33333333-3333-4333-8333-333333333333",
  post_id: "42",
  undoes_action_id: "44444444-4444-4444-8444-444444444444",
  original_snapshot_hash: "a".repeat(64),
  target_state: {
    status: "publish",
    modified_gmt: "2027-03-04T09:00:00",
    content_hash: "b".repeat(64),
  },
  summary: "Cafe\u0301\r\nwrong day",
  expires_at: "2027-03-05T09:00:00.000Z",
};

describe("cmsUnpublishSnapshot", () => {
  it("names the original and its evidence; the expected version is the evidence's modified_gmt", () => {
    const { snapshot, hash } = cmsUnpublishSnapshot(input);
    expect(snapshot).toEqual({
      schema: CMS_UNPUBLISH_SCHEMA,
      action_type: "cms.unpublish_post",
      org_id: input.org_id,
      client_id: input.org_id,
      agent_id: input.agent_id,
      site_id: input.site_id,
      post_id: "42",
      undoes_action_id: input.undoes_action_id,
      original_snapshot_hash: "a".repeat(64),
      expected_version: "2027-03-04T09:00:00",
      target_state: input.target_state,
      // The summary is normalised as every text an approver sees (NFC, LF).
      summary: "Caf\u00e9\nwrong day",
      expires_at: input.expires_at,
    });
    expect(hash).toBe(jcsSha256(snapshot));
    // The vector: a change of the schema's bytes changes every stored approval binding (rule 4).
    expect(hash).toBe("a02b065b29ef643d3d4904122a2b4a6815adddbda1e73694830096f868b7dcd1");
    expect(Object.keys(snapshot)).not.toContain("title");
    expect(Object.keys(snapshot)).not.toContain("content");
  });

  it("every bound field changes the hash; a null summary is kept as null", () => {
    const { hash } = cmsUnpublishSnapshot(input);
    const changed = [
      { ...input, org_id: "77777777-7777-4777-8777-777777777777" },
      { ...input, agent_id: "88888888-8888-4888-8888-888888888888" },
      { ...input, undoes_action_id: "55555555-5555-4555-8555-555555555555" },
      { ...input, original_snapshot_hash: "c".repeat(64) },
      { ...input, target_state: { ...input.target_state, modified_gmt: "2027-03-04T09:00:01" } },
      { ...input, target_state: { ...input.target_state, status: "draft" } },
      { ...input, target_state: { ...input.target_state, content_hash: "d".repeat(64) } },
      { ...input, post_id: "43" },
      { ...input, site_id: "66666666-6666-4666-8666-666666666666" },
      { ...input, summary: null },
      { ...input, expires_at: "2027-03-05T09:00:01.000Z" },
    ];
    for (const c of changed) expect(cmsUnpublishSnapshot(c).hash).not.toBe(hash);
    expect(cmsUnpublishSnapshot({ ...input, summary: null }).snapshot.summary).toBeNull();
  });
});
