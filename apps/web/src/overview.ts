/**
 * The Overview page (redesign spec v1). Until the maintainer makes it the home page, it exists only
 * when the build flag `VITE_OVERVIEW` is "1": linked first under Overview, titled and routed. With
 * the flag off, every page and link stays as it was.
 */
export const OVERVIEW_PATH = "/overview";
export const overviewOn = (): boolean => import.meta.env.VITE_OVERVIEW === "1";
