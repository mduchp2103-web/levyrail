/**
 * The browser tab's title for each dashboard page (WCAG 2.4.2): a screen reader says it when the
 * page changes, and it names the tab, the history entry and a bookmark. It is the page's own
 * heading, never workspace data: an action page is "Action", not its type or content, because
 * the browser keeps titles in its history and may sync them.
 */
import { ACTIVITY_PATH, activityOn } from "./activity-path.js";
import { CONNECTORS_PATH } from "./connectors.js";
import { EMAIL_CHECK_PATH } from "./EmailCheck.js";
import { MEMBERS_PATH, membersOn } from "./members.js";
import { NOTIFICATIONS_PATH } from "./NotificationSettings.js";
import { OVERVIEW_PATH } from "./overview.js";
import { PREVIEW_PATH } from "./PolicyPreview.js";
import { TEMPLATES_PATH, templatesOn } from "./policy-templates.js";
import { REPORT_PATH } from "./Report.js";
import {
  API_KEYS_PATH,
  APPROVALS_PATH,
  BUDGETS_PATH,
  GENERAL_PATH,
  PROFILE_PATH,
  POLICIES_PATH,
} from "./routes.js";
import { VERIFIED_RATE_PAGE, verifiedRateOn } from "./verified-rate.js";
import { WALLETS_PATH } from "./WalletLimits.js";
import { verificationIdOf, verificationsOn } from "./verification.js";
import { WEBHOOKS_PATH, webhooksOn } from "./webhooks.js";

const PAGES: Readonly<Record<string, string>> = {
  [APPROVALS_PATH]: "Approvals",
  [OVERVIEW_PATH]: "Overview",
  "/install": "Install in two minutes",
  "/start": "Get started",
  [API_KEYS_PATH]: "API keys",
  [GENERAL_PATH]: "General",
  [PROFILE_PATH]: "Profile",
  [BUDGETS_PATH]: "Budget",
  // A tab's own heading, then its page (C12, 7994949024): the three Policies tabs differ.
  [POLICIES_PATH]: "Policy in force · Policies",
  [PREVIEW_PATH]: "Preview a draft policy · Policies",
  [EMAIL_CHECK_PATH]: "Confirm an address for alerts",
  [REPORT_PATH]: "Monthly report",
  [WALLETS_PATH]: "Wallet limits",
  [NOTIFICATIONS_PATH]: "Notifications",
  [CONNECTORS_PATH]: "Connectors",
};

/** The Settings hub's sections: their tabs read "<section> · Settings" (C12 7996047988 S1). */
const SETTINGS: ReadonlySet<string> = new Set([
  PROFILE_PATH,
  GENERAL_PATH,
  MEMBERS_PATH,
  NOTIFICATIONS_PATH,
  API_KEYS_PATH,
  WEBHOOKS_PATH,
]);

/** The same paths as the signed-in routes in App.tsx; anything else is "Page not found". */
export function titleOf(path: string): string {
  const action = /^\/actions\/([^/]+)(\/receipt)?$/.exec(path);
  const page =
    action !== null
      ? decodes(action[1] ?? "")
        ? action[2] === undefined
          ? "Action"
          : "Receipt"
        : undefined
      : Object.hasOwn(PAGES, path)
        ? PAGES[path]
        : path === MEMBERS_PATH && membersOn()
          ? "Members"
          : path === VERIFIED_RATE_PAGE && verifiedRateOn()
            ? "Verified rate"
            : path === WEBHOOKS_PATH && webhooksOn()
              ? "Webhooks"
              : path === TEMPLATES_PATH && templatesOn()
                ? "Policy templates · Policies"
                : path === ACTIVITY_PATH && activityOn()
                  ? "Activity"
                  : verificationsOn() && verificationIdOf(path) !== undefined
                    ? "Verification"
                    : undefined;
  if (page === undefined) return "Page not found · Levyrail";
  return SETTINGS.has(path) ? `${page} · Settings · Levyrail` : `${page} · Levyrail`;
}

/** As App.tsx's routes: an id with a malformed escape is no action, and its page is "not found". */
function decodes(id: string): boolean {
  try {
    decodeURIComponent(id);
    return true;
  } catch {
    return false;
  }
}

/** Signed out, every path shows the sign-in page. */
export const SIGNED_OUT_TITLE = "Sign in · Levyrail";
