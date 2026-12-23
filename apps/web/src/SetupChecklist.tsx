import { useEffect, useState } from "react";
import { ApiProblem } from "./api.js";
import type { ChatApi } from "./notifications.js";
import type { OnboardingApi } from "./onboarding.js";
import { type AccountApi, listAllApiKeys } from "./planned-account.js";
import type { PolicyApi } from "./policy.js";
import { Link } from "./router.js";
import { LoadFailed, Loading } from "./PageState.js";
import { API_KEYS_PATH, APPROVALS_PATH, POLICIES_PATH } from "./routes.js";
import { firstActionPath } from "./install-prompt.js";
import { NOTIFICATIONS_PATH } from "./NotificationSettings.js";

export type SetupApi = Pick<AccountApi, "listApiKeys"> &
  Pick<ChatApi, "listChatIdentities"> &
  PolicyApi &
  /** The dashboard always passes it; without it the list uses its own reads only (fallback A). */
  Partial<OnboardingApi>;

/** What a step's own read said. "unknown" is a failed read: never shown as done or as not done. */
type Check = "checking" | "done" | "todo" | "unknown";

const fromRead = <T,>(read: Promise<T>, done: (answer: T) => boolean): Promise<Check> =>
  read.then(
    (answer) => (done(answer) ? "done" : "todo"),
    () => "unknown",
  );

interface Step {
  readonly id: string;
  readonly label: string;
  readonly to: string | null;
  readonly check: Check | "manual";
}

const STATE: Record<Check | "manual", string> = {
  checking: "Checking…",
  done: "Done",
  todo: "Not done yet",
  unknown: "Could not check",
  manual: "Not tracked yet",
};

/** What the list read itself. `action` null: it did not read it, the page's action watch tells. */
interface Reads {
  readonly key: Check;
  readonly action: Check | null;
  readonly decide: Check | "manual";
  readonly chat: Check;
  readonly policy: Check;
}

const CHECKING: Reads = {
  key: "checking",
  action: "checking",
  decide: "checking",
  chat: "checking",
  policy: "checking",
};
const tick = (done: boolean): Check => (done ? "done" : "todo");

/**
 * The setup steps of the signed-in org. Every tick comes from `GET /v1/onboarding` (spec §4.17),
 * one read on every visit; nothing is stored, so a revoked key or a removed chat account shows the
 * step as not done again, and a person's decision is told apart from a policy ALLOW. An API
 * without the route (`404`) gets the earlier option A (#278 7604429261): the org's key, chat and
 * policy reads, the page's own action watch, and no tick for a decision. Any other failure is
 * "Could not check", never a guess. `actionSeen` is what the page's action watch found (null
 * while it looks, "unknown" while its first look failed); either source seeing an action ticks
 * it. Every step is in the list from the start with "Checking…", so nothing moves when answers
 * come.
 */
export function SetupChecklist({
  api,
  actionSeen,
  keyMade,
}: {
  api: SetupApi;
  /** null while the page's first look is out; "unknown" when it failed and is being retried. */
  actionSeen: boolean | null | "unknown";
  keyMade: boolean;
}) {
  const [reads, setReads] = useState<Reads>(CHECKING);
  // "Try again" under the list: a read changes nothing, so reading again is always safe.
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let current = true;
    setReads(CHECKING);
    const set = (name: "key" | "chat" | "policy") => (check: Check) => {
      if (current) setReads((before) => ({ ...before, [name]: check }));
    };
    const readEach = () => {
      void fromRead(listAllApiKeys(api), (keys) =>
        keys.some((k) => k.kind === "agent" && k.revoked_at === null),
      ).then(set("key"));
      void fromRead(api.listChatIdentities(), (list) =>
        list.identities.some((identity) => identity.state === "live"),
      ).then(set("chat"));
      // Every org starts with a default version 1 (C3 7618721116, spec §4.17): published means a
      // version the org made itself, 2 or later.
      void fromRead(
        api.getPolicy(),
        (policy) => policy.version !== null && policy.version >= 2,
      ).then(set("policy"));
    };
    const fallback = () => {
      setReads((before) => ({ ...before, action: null, decide: "manual" }));
      readEach();
    };
    if (api.getOnboarding === undefined) fallback();
    else
      void api.getOnboarding().then(
        (steps) => {
          if (!current) return;
          setReads({
            key: tick(steps.agent_key),
            action: tick(steps.agent_called),
            decide: tick(steps.person_decided),
            chat: tick(steps.chat_connected),
            policy: tick(steps.policy_published),
          });
        },
        (err: unknown) => {
          if (!current) return;
          // A 404 is an API from before §4.17; anything else says nothing about any step.
          if (err instanceof ApiProblem && err.problem.status === 404) fallback();
          else
            setReads({
              key: "unknown",
              action: "unknown",
              decide: "unknown",
              chat: "unknown",
              policy: "unknown",
            });
        },
      );
    return () => {
      current = false;
    };
  }, [api, attempt]);

  const seen: Check =
    actionSeen === null
      ? "checking"
      : actionSeen === "unknown"
        ? "unknown"
        : actionSeen
          ? "done"
          : "todo";

  const steps: readonly Step[] = [
    {
      id: "key",
      label: "Create an agent key",
      to: API_KEYS_PATH,
      check: keyMade ? "done" : reads.key,
    },
    {
      id: "action",
      label: "Your agent proposes its first action",
      // On /start itself when there is no one-click install: no link back to this page.
      to: firstActionPath() === "/start" ? null : firstActionPath(),
      check: seen === "done" || reads.action === null ? seen : reads.action,
    },
    { id: "decide", label: "Approve or reject an action", to: APPROVALS_PATH, check: reads.decide },
    {
      id: "chat",
      label: "Connect Telegram or Slack for approvals",
      to: NOTIFICATIONS_PATH,
      check: reads.chat,
    },
    { id: "policy", label: "Publish your policy", to: POLICIES_PATH, check: reads.policy },
  ];
  const tracked = steps.filter((s) => s.check !== "manual");
  const done = tracked.filter((s) => s.check === "done").length;
  const settled = tracked.every((s) => s.check !== "checking");
  const unknown = tracked.filter((s) => s.check === "unknown").length;
  // An unknown that only the page's action watch can clear (an API without §4.17): reading the
  // checklist again would not change it, and the watch looks again on its own.
  const watchOnly = reads.action === null && seen === "unknown" ? 1 : 0;
  const ownUnknown = unknown - watchOnly;

  return (
    <section className="setup-checklist" aria-labelledby="setup-checklist-title">
      <h2 id="setup-checklist-title">Your setup</h2>
      <p data-testid="setup-progress">
        {settled ? `${done} of ${tracked.length} checked steps done.` : "Checking your setup…"}
      </p>
      <ul>
        {steps.map((step) => (
          <li key={step.id} data-testid={`setup-${step.id}`} data-state={step.check}>
            <span className="setup-mark" aria-hidden="true">
              {step.check === "done" ? "✓" : step.check === "unknown" ? "?" : "○"}
            </span>{" "}
            {step.to === null ? step.label : <Link to={step.to}>{step.label}</Link>}
            {": "}
            <span className="setup-state">{STATE[step.check]}</span>
          </li>
        ))}
      </ul>
      {!settled && attempt > 0 && (
        // Shown while a "Try again" reads: the focus then goes to the new alert if it fails again.
        <Loading>Checking your setup again…</Loading>
      )}
      {settled && unknown > 0 && (
        // The count above is of steps known to be done: a step that could not be checked is not
        // counted as done or as not done, and this line says how many there are.
        <LoadFailed
          {...(ownUnknown > 0
            ? {
                onRetry: () => {
                  setAttempt((n) => n + 1);
                },
              }
            : {})}
        >
          {unknown === tracked.length
            ? "Your setup could not be checked, so no step is known to be done or not done."
            : `${unknown} of ${tracked.length} steps could not be checked.`}
          {ownUnknown === 0 && " Looking again on its own…"}
        </LoadFailed>
      )}
    </section>
  );
}
