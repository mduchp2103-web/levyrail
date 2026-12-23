import { PREVIEW_PATH } from "./PolicyPreview.js";
import { TEMPLATES_PATH, templatesOn } from "./policy-templates.js";
import { POLICIES_PATH } from "./routes.js";
import { Link } from "./router.js";
import { Icon, type IconName } from "./ui/Icon.js";
import "./policy-tabs.css";

/**
 * The tabs of Policies (C12's nav map §1: "Templates is a tab inside"): the policy, its
 * plain-language preview and, behind `VITE_POLICY_TEMPLATES`, the templates. Each tab is its own
 * address, so these are links in a navigation, the current one marked `aria-current="page"`,
 * not an ARIA tab panel. A template that is hidden is not rendered at all.
 */
export function PolicyTabs() {
  const tabs: readonly { to: string; label: string; icon: IconName }[] = [
    { to: POLICIES_PATH, label: "Policy", icon: "policy" },
    { to: PREVIEW_PATH, label: "Preview", icon: "eye" },
    ...(templatesOn()
      ? [{ to: TEMPLATES_PATH, label: "Templates", icon: "template" as const }]
      : []),
  ];
  return (
    <nav aria-label="Policies" className="policy-tabs">
      {tabs.map((t) => (
        <Link key={t.to} to={t.to} className="policy-tab">
          <Icon name={t.icon} />
          {t.label}
        </Link>
      ))}
    </nav>
  );
}
