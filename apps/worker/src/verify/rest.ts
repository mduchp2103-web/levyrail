import { type CmsReader, type CmsSiteRef, cmsContentHash } from "@levyrail/contracts";
import type { CheckOutcome } from "@levyrail/db";

/**
 * V1 `rest_readback` (ADR-001 §8, LEV-003 spec §3): a fresh read of the post by id with the
 * technical account. pass = published and the normalised title/content hash equals the
 * snapshot's; fail = proven not published or different content; unknown = the read failed or
 * returned too little to compare. The link for the public check comes from this read.
 */

/** Origin and path only, for evidence; null when the link is not an absolute URL. */
const cleanLink = (link: unknown) => {
  if (typeof link !== "string" || !URL.canParse(link)) return null;
  const u = new URL(link);
  return `${u.protocol}//${u.host}${u.pathname}`;
};

export async function restReadback(
  reader: CmsReader,
  site: CmsSiteRef,
  postId: string,
  expected: { readonly title: string; readonly content: string },
  now: () => Date,
): Promise<{
  readonly outcome: CheckOutcome;
  /** Origin and path of the post's link (evidence form); null unless the read-back passed. */
  readonly link: string | null;
  /** The link exactly as the CMS gave it, for the public check only; never stored. */
  readonly permalink: string | null;
}> {
  const expectedHash = cmsContentHash(expected.title, expected.content);
  const base = {
    request: { method: "GET", path: `posts/${postId}`, context: "edit" },
    post_id: postId,
  };
  let post;
  try {
    post = await reader.readPost(site, postId);
  } catch {
    // A fixed code: nothing from the reader's exception goes into stored evidence.
    const error = "read_failed";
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
      permalink: null,
    };
  }
  // Too little to compare → unknown, never a pass or a fail (ADR-001c §3).
  const complete =
    typeof post.status === "string" &&
    post.status !== "" &&
    typeof post.title === "string" &&
    typeof post.content === "string" &&
    typeof post.postId === "string";
  if (!complete)
    return {
      outcome: {
        check: "rest_readback",
        result: "unknown",
        evidence: {
          ...base,
          fetched_at: now().toISOString(),
          expected_content_hash: expectedHash,
          error: "incomplete_readback",
        },
        checkedAt: now(),
      },
      link: null,
      permalink: null,
    };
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
        link: cleanLink(post.link),
        error: null,
      },
      checkedAt: now(),
    },
    link: result === "pass" ? cleanLink(post.link) : null,
    // The real permalink (query routing included) for the guarded public check, which re-checks
    // scheme, host and userinfo itself; only the cleaned `link` is ever stored (Codex, #110).
    permalink:
      result === "pass" && typeof post.link === "string" && URL.canParse(post.link)
        ? post.link
        : null,
  };
}
