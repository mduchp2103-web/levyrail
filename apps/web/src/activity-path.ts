/**
 * The Activity page (redesign spec v1). Until the maintainer swaps it in for Approvals, it exists
 * only when the build flag `VITE_ACTIVITY` is "1": linked under Activity, titled and routed. With
 * the flag off, every page and link stays as it was.
 */
export const ACTIVITY_PATH = "/activity";
export const activityOn = (): boolean => import.meta.env.VITE_ACTIVITY === "1";
