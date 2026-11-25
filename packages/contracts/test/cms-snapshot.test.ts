// ADR-001 §7: the normaliser and hashes shared by the snapshot, the dispatch check and the
// CMS adapter's read-back (Codex request on #58 at 3762239).
import { describe, expect, it } from "vitest";
import {
  CMS_PUBLISH_SCHEMA,
  cmsContentHash,
  cmsPublishSnapshot,
  normalizeText,
} from "../src/index.js";

const decomposed = "Café Việt"; // e + combining acute; e + dot below + circumflex
const composed = "Café Việt";

describe("normalizeText", () => {
  it("composes decomposed Unicode to NFC", () => {
    expect(decomposed).not.toBe(composed);
    expect(normalizeText(decomposed)).toBe(composed);
  });

  it("turns CRLF and a lone CR into LF, and leaves LF alone", () => {
    expect(normalizeText("a\r\nb\rc\nd")).toBe("a\nb\nc\nd");
    expect(normalizeText("\r\r\n\n")).toBe("\n\n\n");
  });

  it("is idempotent", () => {
    const once = normalizeText(`${decomposed}\r\n${decomposed}\r`);
    expect(normalizeText(once)).toBe(once);
  });
});

describe("cmsContentHash", () => {
  it("is equal for NFD/CRLF and NFC/LF forms of the same text", () => {
    expect(cmsContentHash(decomposed, "line 1\r\nline 2\rline 3")).toBe(
      cmsContentHash(composed, "line 1\nline 2\nline 3"),
    );
  });

  it("differs when title or content differ, and title/content are not interchangeable", () => {
    const h = cmsContentHash("a", "b");
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(cmsContentHash("a", "c")).not.toBe(h);
    expect(cmsContentHash("b", "a")).not.toBe(h);
    expect(cmsContentHash("a ", "b")).not.toBe(h);
  });
});

describe("cmsPublishSnapshot", () => {
  const input = {
    org_id: "0190f5d2-0000-7000-8000-000000000001",
    agent_id: "0190f5d2-0000-7000-8000-000000000002",
    site_id: "0190f5d2-0000-7000-8000-000000000003",
    post_id: "42",
    draft_version: "2026-11-24T10:00:00",
    title: decomposed,
    content: "x\r\ny",
    expires_at: "2026-11-25T10:00:00.000Z",
  };

  it("stores normalised text and hashes the same for equivalent input", () => {
    const a = cmsPublishSnapshot(input);
    const b = cmsPublishSnapshot({ ...input, title: composed, content: "x\ny" });
    expect(a.snapshot).toMatchObject({
      schema: CMS_PUBLISH_SCHEMA,
      action_type: "cms.publish_post",
      client_id: input.org_id,
      title: composed,
      content: "x\ny",
    });
    expect(a.hash).toBe(b.hash);
  });

  it("changes the hash when the target, draft version or expiry changes", () => {
    const h = cmsPublishSnapshot(input).hash;
    for (const change of [
      { post_id: "43" },
      { site_id: "0190f5d2-0000-7000-8000-000000000004" },
      { draft_version: "2026-11-24T10:00:01" },
      { expires_at: "2026-11-25T10:00:01.000Z" },
    ])
      expect(cmsPublishSnapshot({ ...input, ...change }).hash).not.toBe(h);
  });
});
