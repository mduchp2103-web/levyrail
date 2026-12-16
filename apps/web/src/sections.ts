/**
 * The dashboard's route map: which page sits in which group of the sidebar (IA, #278 7744164532).
 * The paths are the pages' own, unchanged, so a bookmark or a link keeps working. A group with no
 * live page is left out (Clients has no page yet); a page joins its group when its route is on
 * production, behind its own flag until then. Usage and the kill switch are not in a group: the
 * sidebar keeps that one link at its foot, one click from every page.
 */
import { NOTIFICATIONS_PATH } from "./NotificationSettings.js";
import { REPORT_PATH } from "./Report.js";
import { WALLETS_PATH } from "./WalletLimits.js";
import { MEMBERS_PATH } from "./members.js";

export interface SectionLink {
  readonly label: string;
  readonly to: string;
}
export interface SectionGroup {
  readonly id: string;
  readonly label: string;
  readonly links: readonly SectionLink[];
}

/** The page one click from every page: usage and the kill switch. */
export const PINNED: SectionLink = { label: "Usage and kill switch", to: "/usage" };

export function sectionGroups(on: { readonly install: boolean; readonly members: boolean }) {
  const groups: SectionGroup[] = [
    {
      id: "overview",
      label: "Overview",
      links: [
        { label: "Get started", to: "/start" },
        ...(on.install ? [{ label: "Install", to: "/install" }] : []),
      ],
    },
    { id: "activity", label: "Activity", links: [{ label: "Approvals", to: "/" }] },
    {
      id: "agents",
      label: "Agents",
      links: [
        { label: "Policy", to: "/policy" },
        { label: "Budget", to: "/budget" },
        { label: "Wallets", to: WALLETS_PATH },
      ],
    },
    {
      id: "connections",
      label: "Connections",
      links: [{ label: "Notifications", to: NOTIFICATIONS_PATH }],
    },
    { id: "clients", label: "Clients", links: [] },
    { id: "reports", label: "Reports", links: [{ label: "Report", to: REPORT_PATH }] },
    {
      id: "settings",
      label: "Settings",
      links: [
        { label: "API keys", to: "/keys" },
        ...(on.members ? [{ label: "Members", to: MEMBERS_PATH }] : []),
      ],
    },
  ];
  return groups.filter((group) => group.links.length > 0);
}
