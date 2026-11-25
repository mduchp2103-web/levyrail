import { type CmsReader, type CmsSiteRef, cmsContentHash } from "@levyrail/contracts";
import type { CheckOutcome } from "@levyrail/db";

/**
 * V1 `rest_readback` (ADR-001 §8, LEV-003 spec §3): a fresh read of the post by id with the
 * technical account. pass = published and the normalised title/content hash equals the
 * snapshot's; fail = proven not published or different content; unknown = the read failed or
 * returned too little to compare. The link for the public check comes from this read.
 */
export async function restReadback(
  reader: CmsReader,
  site: CmsSiteRef,
  postId: string,
  expected: { readonly title: string; readonly content: string },
  now: () => Date,
): Promise<{ readonly outcome: CheckOutcome; readonly link: string | null }> {
  const expectedHash = cmsContentHash(expected.title, expected.content);
  const base = {
    request: { method: "GET", path: `posts/${postId}`, context: "edit" },
    post_id: postId,
  };
  let post;
  try {
    post = await reader.readPost(site, postId);
  } catch (e) {
    const error =
      e instanceof Error && /^[a-z_0-9]{1,40}$/.test(e.message) ? e.message : "read_failed";
    return {
      outcome: {
        check: "rest_readback",
        result: "unknown",
        evidence: {
          ...base,
          fetched_at: now().toISOString(),
          expected_content_hash: expectedHash,
          error,
        },
        checkedAt: now(),
      },
      link: null,
    };
  }
  const contentHash = cmsContentHash(post.title, post.content);
  const checks = {
    post_id: post.postId === postId,
    published: post.status === "publish",
    content: contentHash === expectedHash,
  };
  const result = !checks.post_id || !checks.published || !checks.content ? "fail" : "pass";
  return {
    outcome: {
      check: "rest_readback",
      result,
      evidence: {
        ...base,
        fetched_at: now().toISOString(),
        status: post.status,
        modified_gmt: post.version,
        content_hash: contentHash,
        expected_content_hash: expectedHash,
        checks,
        link: post.link,
        error: null,
      },
      checkedAt: now(),
    },
    link: result === "pass" ? post.link : null,
  };
}
