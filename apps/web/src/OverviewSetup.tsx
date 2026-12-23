import { useEffect, useState } from "react";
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

/**
 * The Overview's setup card (redesign spec v1): the ticks of `GET /v1/onboarding` (spec §4.17),
 * one read per visit. A step is ticked only on the API's word: while the read is out nothing is
 * shown, a failed read shows no ticks and points to /start, and the card goes once all are done.
 */
export function OverviewSetup({ api }: { api: OnboardingApi }) {
  const [steps, setSteps] = useState<OnboardingSteps | "failed" | undefined>(undefined);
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
  return (
    <Checklist
      title="Set up Levyrail"
      steps={STEPS.map((s) => ({
        id: s.key,
        label: s.label,
        done: steps[s.key],
        action: <Link to={s.to}>Start</Link>,
      }))}
    />
  );
}
