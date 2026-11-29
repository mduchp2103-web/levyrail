/** The CMS binding of a `cms_post` action (ADR-006 §2.7). */
export interface CmsPostTarget {
  readonly workflowId: string;
  readonly siteId: string;
  readonly postId: string;
  readonly draftVersion: string;
}

/**
 * The CMS target of an action, or null for a `generic` one. `actions_target_shape` guarantees
 * all four for `cms_post`; code that serves only the CMS path narrows with this and treats null
 * as "not this kind of action".
 */
export function cmsPostTarget(a: {
  readonly workflowId: string | null;
  readonly siteId: string | null;
  readonly postId: string | null;
  readonly draftVersion: string | null;
}): CmsPostTarget | null {
  const { workflowId, siteId, postId, draftVersion } = a;
  if (workflowId === null || siteId === null || postId === null || draftVersion === null)
    return null;
  return { workflowId, siteId, postId, draftVersion };
}
