import { type ReactNode, useState } from "react";
import type { SignedIn } from "./Callback.js";
import { MEMBERS_PATH, membersOn } from "./members.js";
import { NOTIFICATIONS_PATH } from "./NotificationSettings.js";
import { Link } from "./router.js";
import { API_KEYS_PATH, GENERAL_PATH, PROFILE_PATH } from "./routes.js";

export { PROFILE_PATH };
import { Badge } from "./ui/Badge.js";
import { Button } from "./ui/Button.js";
import { Card } from "./ui/Card.js";
import { Icon, type IconName } from "./ui/Icon.js";
import { WEBHOOKS_PATH, webhooksOn } from "./webhooks.js";

interface Section {
  href: string;
  label: string;
  icon: IconName;
}

/**
 * The Settings hub (brief 7857064738 point 5, C12's map 7857355028 §3): two scopes, never mixed.
 * A section whose API does not exist yet is not listed (spec request levyrail-ops #4 7990232178):
 * sign-in methods, sessions, data and export, danger zone.
 */
export function settingsSections(): { account: Section[]; organization: Section[] } {
  const org: (Section | false)[] = [
    { href: GENERAL_PATH, label: "General", icon: "building-2" },
    membersOn() && { href: MEMBERS_PATH, label: "Members", icon: "users" },
    { href: NOTIFICATIONS_PATH, label: "Approval channels", icon: "notifications" },
    { href: API_KEYS_PATH, label: "API keys", icon: "keys" },
    webhooksOn() && { href: WEBHOOKS_PATH, label: "Webhooks", icon: "webhook" },
  ];
  return {
    account: [{ href: PROFILE_PATH, label: "Profile", icon: "user-round" }],
    organization: org.filter((s): s is Section => s !== false),
  };
}

/** True when the path is one of the hub's sections (a sub-page such as the e-mail check is not). */
export function isSettingsPath(path: string): boolean {
  const { account, organization } = settingsSections();
  return [...account, ...organization].some((s) => s.href === path);
}

/**
 * The hub's own list of sections beside the page (above it on a phone). It stays drawn while the
 * section's page loads, so moving between sections shifts nothing.
 */
export function SettingsFrame({ children }: { children: ReactNode }) {
  const { account, organization } = settingsSections();
  // The group titles are not headings: the page's h1 comes first for a screen reader, and the
  // title of the group is the name of its list (walk 12, W12-1).
  const group = (title: string, items: Section[]) => (
    <div className="lr-settings-group">
      <p className="lr-settings-group-title" id={`lr-settings-group-${title.toLowerCase()}`}>
        {title}
      </p>
      <ul aria-labelledby={`lr-settings-group-${title.toLowerCase()}`}>
        {items.map((s) => (
          <li key={s.href}>
            <Link to={s.href} className="go">
              <Icon name={s.icon} />
              {s.label}
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
  return (
    <div className="lr-settings">
      <nav className="lr-settings-nav" aria-label="Settings">
        {group("Account", account)}
        {group("Organization", organization)}
      </nav>
      <div className="lr-settings-page">{children}</div>
    </div>
  );
}

/** Account › Profile: who is signed in, as the session says. Read-only until a profile API exists. */
export function Profile({ session }: { session: SignedIn }) {
  return (
    <section>
      <h1>Profile</h1>
      <Card title="Your profile" description="Shown to the members of your organization.">
        <dl className="lr-settings-fields">
          <dt>Name</dt>
          <dd>{session.user.display_name ?? "Not set"}</dd>
          <dt>E-mail</dt>
          <dd>{session.user.email}</dd>
        </dl>
      </Card>
    </section>
  );
}

type Copy = (text: string) => Promise<void>;
const writeToClipboard: Copy = (text) => navigator.clipboard.writeText(text);

/**
 * Organization › General, its first card: the name, the ID with a copy button, the plan. The plan
 * comes from the page's usage read; until it answers, no plan is claimed.
 */
export function OrganizationCard({
  session,
  plan,
  copy = writeToClipboard,
}: {
  session: SignedIn;
  /** loading while the usage read is on its way; failed when it did not answer. */
  plan: { kind: "loading" | "failed" } | { kind: "ready"; name: string };
  copy?: Copy;
}) {
  const [copied, setCopied] = useState<"yes" | "no" | null>(null);
  const copyId = () => {
    // A clipboard that throws before it returns a promise (no Clipboard API) counts as a failure.
    let done: Promise<void>;
    try {
      done = copy(session.org.id);
    } catch {
      done = Promise.reject(new Error("no clipboard"));
    }
    done.then(
      () => {
        setCopied("yes");
      },
      () => {
        setCopied("no");
      },
    );
  };
  return (
    <Card title="Organization" description="The name and ID your agents and receipts carry.">
      <dl className="lr-settings-fields">
        <dt>Name</dt>
        <dd>{session.org.name}</dd>
        <dt>Organization ID</dt>
        <dd className="lr-settings-id">
          <code>{session.org.id}</code>
          <Button size="sm" icon={<Icon name="copy" />} onClick={copyId}>
            Copy ID
          </Button>
          <span role="status">
            {copied === "yes" ? "Copied." : copied === "no" ? "Could not copy. Select the ID." : ""}
          </span>
        </dd>
        <dt>Plan</dt>
        <dd>
          {plan.kind === "ready" ? (
            <Badge tone="info">{plan.name}</Badge>
          ) : plan.kind === "loading" ? (
            "Loading…"
          ) : (
            "Could not load the plan."
          )}
        </dd>
      </dl>
    </Card>
  );
}
