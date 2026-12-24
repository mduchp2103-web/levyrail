/**
 * Dashboard IA v2 routes (C12's route map, levyrail-ops #4 7857355028 §4 and 7860429603). Every
 * old path redirects to its new one as a replace (no extra history entry), keeping the query and
 * the hash: links in sent emails (the address check's `#token=`), bookmarks and docs keep working.
 * `/start` stays until the Overview's Recommendations card ships (PR4).
 */
export const APPROVALS_PATH = "/approvals";
export const POLICIES_PATH = "/policies";
export const BUDGETS_PATH = "/budgets";
export const AGENTS_PATH = "/agents";
export const API_KEYS_PATH = "/settings/api-keys";
/** Usage and plan sit under General; the kill switch moves to the top bar (PR1c). */
export const GENERAL_PATH = "/settings/general";
/** Account › Profile in the Settings hub (C12's map §3). */
export const PROFILE_PATH = "/account/profile";

const REDIRECTS: Readonly<Record<string, string>> = {
  "/": "/overview",
  "/policy": POLICIES_PATH,
  "/policy/preview": "/policies/preview",
  "/policy/templates": "/policies/templates",
  "/budget": BUDGETS_PATH,
  "/verified-rate": AGENTS_PATH,
  "/connectors": "/connections",
  "/report": "/reports",
  "/keys": API_KEYS_PATH,
  "/settings": GENERAL_PATH,
  "/members": "/settings/members",
  "/settings/notifications": "/settings/approval-channels",
  "/settings/notifications/email": "/settings/approval-channels/email",
  "/usage": `${GENERAL_PATH}#usage`,
};

/**
 * Where an old path now lives, with the query and hash carried over; `null` for a current path.
 * A hash in the target (`#usage`) gives way to the one the old link carried.
 */
export function redirectFor(path: string, search: string, hash: string): string | null {
  const target = Object.hasOwn(REDIRECTS, path) ? REDIRECTS[path] : undefined;
  if (target === undefined) return null;
  const [to = target, own = ""] = target.split("#");
  return `${to}${search}${hash !== "" ? hash : own !== "" ? `#${own}` : ""}`;
}

/**
 * Whether `pathname` is `page` or an old path that redirects to it. A page that takes something
 * out of the address at start-up (the e-mail check's token, a connect's return) reads it at the
 * old path too, before the redirect: links in sent e-mails and the API's own redirects still
 * name the old path.
 */
export function isPathOf(pathname: string, page: string): boolean {
  if (pathname === page) return true;
  const target = Object.hasOwn(REDIRECTS, pathname) ? REDIRECTS[pathname] : undefined;
  return target !== undefined && target.split("#")[0] === page;
}
