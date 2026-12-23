import { useEffect, useState } from "react";
import { Icon } from "./ui/Icon.js";
import type { OnboardingApi, OnboardingSteps } from "./onboarding.js";
import { Link } from "./router.js";
import { Checklist } from "./ui/Checklist.js";
import { API_KEYS_PATH, POLICIES_PATH } from "./routes.js";
import { NOTIFICATIONS_PATH } from "./NotificationSettings.js";

/** The steps of the setup, in order, each with the page that does it (as on /start). */
const STEPS: readonly { key: keyof OnboardingSteps; label: string; to: string }[] = [
  { key: "agent_key", label: "Create an agent key", to: API_KEYS_PATH },
  { key: "agent_called", label: "Your agent proposes its first action", to: "/install" },
  { key: "person_decided", label: "Approve or reject an action", to: "/" },
  {
    key: "chat_connected",
    label: "Connect Telegram or Slack for approvals",
    to: NOTIFICATIONS_PATH,
  },
  { key: "policy_published", label: "Publish your policy", to: POLICIES_PATH },
];

/** Where one person's dismissals in one org are kept: a choice of display only, on this device. */
const storeKey = (who: string) => `lr-dismissed-setup:${who}`;
function readDismissed(who: string | undefined): ReadonlySet<string> {
  if (who === undefined) return new Set();
  try {
    const raw: unknown = JSON.parse(window.localStorage.getItem(storeKey(who)) ?? "[]");
    return new Set(Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string") : []);
  } catch {
    return new Set();
  }
}
function writeDismissed(who: string, ids: ReadonlySet<string>) {
  try {
    window.localStorage.setItem(storeKey(who), JSON.stringify([...ids]));
  } catch {
    // Storage refused (private mode, full): the dismissal holds for this visit only.
  }
}

/**
 * The Overview's setup card (redesign spec v1): the ticks of `GET /v1/onboarding` (spec §4.17),
 * one read per visit. A step is ticked only on the API's word: while the read is out nothing is
 * shown, a failed read shows no ticks and points to /start, and the card goes once all are done.
 */
export function OverviewSetup({
  api,
  who,
}: {
  api: OnboardingApi;
  /**
   * `org:user` of the signed-in person (IA v2 Recommendations): each step not done can then be
   * dismissed, for this person in this org only. Without it nothing can be dismissed.
   */
  who?: string;
}) {
  const [steps, setSteps] = useState<OnboardingSteps | "failed" | undefined>(undefined);
  const [dismissed, setDismissed] = useState(() => ({ who, ids: readDismissed(who) }));
  // Another person or org: their own dismissals, never the last person's.
  const hidden = dismissed.who === who ? dismissed.ids : readDismissed(who);
  const dismiss = (id: string) => {
    if (who === undefined) return;
    const ids = new Set(hidden).add(id);
    writeDismissed(who, ids);
    setDismissed({ who, ids });
  };
  const showAll = () => {
    if (who === undefined) return;
    writeDismissed(who, new Set());
    setDismissed({ who, ids: new Set() });
  };
  useEffect(() => {
    let live = true;
    api.getOnboarding().then(
      (s) => {
        if (live) setSteps(s);
      },
      () => {
        if (live) setSteps("failed");
      },
    );
    return () => {
      live = false;
    };
  }, [api]);

  if (steps === undefined) return null;
  if (steps === "failed")
    return (
      <p className="overview-setup-failed">
        Could not check your setup. <Link to="/start">See the steps</Link>
      </p>
    );
  if (STEPS.every((s) => steps[s.key])) return null;
  // A step is hidden only while not done: once done it shows as done again.
  const shown = STEPS.filter((s) => steps[s.key] || !hidden.has(s.key));
  const hiddenCount = STEPS.length - shown.length;
  if (shown.every((s) => steps[s.key])) return null;
  return (
    <div className="overview-setup">
      <Checklist
        title="Set up Levyrail"
        steps={shown.map((s) => ({
          id: s.key,
          label: s.label,
          done: steps[s.key],
          action: (
            <>
              <Link className="go" to={s.to}>
                Start<span className="lr-visually-hidden">: {s.label}</span>
              </Link>
              {who !== undefined && (
                <button
                  type="button"
                  className="overview-setup-dismiss"
                  aria-label={`Dismiss: ${s.label}`}
                  title="Dismiss"
                  onClick={() => {
                    dismiss(s.key);
                  }}
                >
                  <Icon name="x" />
                </button>
              )}
            </>
          ),
        }))}
      />
      {hiddenCount > 0 && (
        <button type="button" className="overview-setup-show" onClick={showAll}>
          {`Show ${String(hiddenCount)} hidden ${hiddenCount === 1 ? "step" : "steps"}`}
        </button>
      )}
    </div>
  );
}
