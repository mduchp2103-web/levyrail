import { useEffect, useState } from "react";
import type { ChatApi } from "./notifications.js";
import { type AccountApi, listAllApiKeys } from "./planned-account.js";
import type { PolicyApi } from "./policy.js";
import { Link } from "./router.js";

export type SetupApi = Pick<AccountApi, "listApiKeys"> &
  Pick<ChatApi, "listChatIdentities"> &
  PolicyApi;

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
  readonly to: string;
  readonly check: Check | "manual";
}

const STATE: Record<Check | "manual", string> = {
  checking: "Checking…",
  done: "Done",
  todo: "Not done yet",
  unknown: "Could not check",
  manual: "Not tracked yet",
};

/**
 * The setup steps of the signed-in org (#278 7604429261, option A: existing reads only). Each tick
 * comes from the org's own data, read on every visit; nothing is stored, so a revoked key or a
 * removed chat account shows the step as not done again. `actionSeen` is what the page's own
 * action watch found (null while it looks, "unknown" while its first look failed), so the list asks for no action of its own. A person
 * deciding an action cannot be read apart from a policy ALLOW today, so that step is not ticked.
 * Every step is in the list from the start with "Checking…", so nothing moves when answers come.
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
  const [reads, setReads] = useState<{
    key: Check;
    chat: Check;
    policy: Check;
  }>({ key: "checking", chat: "checking", policy: "checking" });

  useEffect(() => {
    let current = true;
    setReads({ key: "checking", chat: "checking", policy: "checking" });
    const set = (name: "key" | "chat" | "policy") => (check: Check) => {
      if (current) setReads((before) => ({ ...before, [name]: check }));
    };
    void fromRead(listAllApiKeys(api), (keys) =>
      keys.some((k) => k.kind === "agent" && k.revoked_at === null),
    ).then(set("key"));
    void fromRead(api.listChatIdentities(), (list) =>
      list.identities.some((identity) => identity.state === "live"),
    ).then(set("chat"));
    // Every org starts with a default version 1 (C3 7618721116, spec §4.17): published means a
    // version the org made itself, 2 or later.
    void fromRead(api.getPolicy(), (policy) => policy.version !== null && policy.version >= 2).then(
      set("policy"),
    );
    return () => {
      current = false;
    };
  }, [api]);

  const steps: readonly Step[] = [
    {
      id: "key",
      label: "Create an agent key",
      to: "/keys",
      check: keyMade ? "done" : reads.key,
    },
    {
      id: "action",
      label: "Your agent proposes its first action",
      to: "/install",
      check:
        actionSeen === null
          ? "checking"
          : actionSeen === "unknown"
            ? "unknown"
            : actionSeen
              ? "done"
              : "todo",
    },
    { id: "decide", label: "Approve or reject an action", to: "/", check: "manual" },
    {
      id: "chat",
      label: "Connect Telegram or Slack for approvals",
      to: "/settings/notifications",
      check: reads.chat,
    },
    { id: "policy", label: "Publish your policy", to: "/policy", check: reads.policy },
  ];
  const tracked = steps.filter((s) => s.check !== "manual");
  const done = tracked.filter((s) => s.check === "done").length;
  const settled = tracked.every((s) => s.check !== "checking");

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
            <Link to={step.to}>{step.label}</Link>
            {": "}
            <span className="setup-state">{STATE[step.check]}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
