import { type CmsReader, type CmsSiteRef, cmsContentHash } from "@levyrail/contracts";
import type { CheckOutcome } from "@levyrail/db";

/**
 * The `rest_readback` of an undo (`cms.unpublish_post`, ADR-020 §3.2, F1 §4a): a fresh read of the
 * post by id. pass = the same post, `draft`, its `modified_gmt` after the undo's token (the
 * attempt's start, recorded before the write), and the title and content hash of the original's
 * evidence (the undo changed the status only). The same second as the token is `unknown`
 * (`same_second_as_token`); a stamp before it is a fail (`object_older_than_token`): the change is
 * not shown to be the undo's. A failed or incomplete read is `unknown`, never a pass (rule 6).
 * The evidence holds ids, states and times only, never the title, the text or their hash (§3.2,
 * test 28).
 */

/** WordPress `modified_gmt`: UTC to the second, with no zone. */
const WP_GMT = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/;
const second = (d: Date) => Math.floor(d.getTime() / 1000);

export async function undoReadback(
  reader: CmsReader,
  site: CmsSiteRef,
  postId: string,
  /** `target_state.content_hash` of the undo's approved snapshot: the original's evidence. */
  expectedHash: string,
  /** `started_at` of the undo's attempt, written before its one write (rule 5). */
  token: Date,
  now: () => Date,
): Promise<CheckOutcome> {
  const base = {
    request: { method: "GET", path: `posts/${postId}`, context: "edit" },
    post_id: postId,
    token_at: new Date(second(token) * 1000).toISOString(),
  };
  const unknown = (error: string): CheckOutcome => ({
    check: "rest_readback",
    result: "unknown",
    evidence: { ...base, fetched_at: now().toISOString(), error },
    checkedAt: now(),
  });
  let post;
  try {
    post = await reader.readPost(site, postId);
  } catch {
    // A fixed code: nothing from the reader's exception goes into stored evidence.
    return unknown("read_failed");
  }
  if (
    typeof post.postId !== "string" ||
    typeof post.status !== "string" ||
    !/^[a-z0-9_-]{1,32}$/.test(post.status) ||
    typeof post.title !== "string" ||
    typeof post.content !== "string" ||
    typeof post.version !== "string" ||
    !WP_GMT.test(post.version)
  )
    return unknown("incomplete_readback");
  const stamped = Math.floor(Date.parse(`${post.version}Z`) / 1000);
  const checks = {
    post_id: post.postId === postId,
    draft: post.status === "draft",
    content: cmsContentHash(post.title, post.content) === expectedHash,
    after_token: stamped > second(token),
  };
  const sameSecond = stamped === second(token);
  const failed =
    !checks.post_id || !checks.draft || !checks.content || (!checks.after_token && !sameSecond);
  const result = failed ? "fail" : sameSecond ? "unknown" : "pass";
  return {
    check: "rest_readback",
    result,
    evidence: {
      ...base,
      fetched_at: now().toISOString(),
      status: post.status,
      modified_gmt: post.version,
      checks,
      failed: stamped < second(token) ? "object_older_than_token" : null,
      error: result === "unknown" ? "same_second_as_token" : null,
    },
    checkedAt: now(),
  };
}
