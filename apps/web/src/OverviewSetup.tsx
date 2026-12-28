import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Icon } from "./ui/Icon.js";
import { CONNECTORS_PATH, type ConnectorsApi } from "./connectors.js";
import type { OnboardingApi, OnboardingSteps } from "./onboarding.js";
import { Link } from "./router.js";
import { Checklist } from "./ui/Checklist.js";
import { API_KEYS_PATH, APPROVALS_PATH, POLICIES_PATH } from "./routes.js";
import { firstActionPath } from "./install-prompt.js";
import { NOTIFICATIONS_PATH } from "./NotificationSettings.js";
import type { PlannedApi } from "./planned.js";
import {
  fromRead,
  onboardingNotServed,
  readSetupFallback,
  type SetupFallbackApi,
} from "./setup-fallback.js";

/** The steps of the setup, in order, each with the page that does it (as on /start). */
const STEPS: readonly { key: keyof OnboardingSteps; label: string; to: string }[] = [
  { key: "agent_key", label: "Create an agent key", to: API_KEYS_PATH },
  { key: "agent_called", label: "Your agent proposes its first action", to: firstActionPath() },
  { key: "person_decided", label: "Approve or reject an action", to: APPROVALS_PATH },
  {
    key: "chat_connected",
    label: "Connect Telegram or Slack for approvals",
    to: NOTIFICATIONS_PATH,
  },
  { key: "policy_published", label: "Publish your policy", to: POLICIES_PATH },
];

/**
 * The first step on the path that needs no plan (maintainer 8135868321, C9 row 1): a source that
 * verify can read. Ticked from the connector list, the API's word too: one live Notion account.
 * Shopify, which verify also takes, is not named: the dashboard cannot connect it yet (C12, C9
 * 8137410799). A first check cannot be ticked: verify writes
 * no action and §4.17 has no key for it, so no step is offered for it.
 */
const SOURCE = {
  key: "source_connected",
  label: "Connect Notion",
  to: CONNECTORS_PATH,
} as const;
const VERIFIABLE: ReadonlySet<string> = new Set(["notion"]);
type SourceApi = Pick<ConnectorsApi, "listConnectorAccounts">;

/** The steps an API without §4.17 can tell (as /start's fallback): a decision is not tracked. */
const FALLBACK_KEYS: readonly (keyof OnboardingSteps)[] = [
  "agent_key",
  "agent_called",
  "chat_connected",
  "policy_published",
];

type Ticks = Readonly<Partial<Record<keyof OnboardingSteps, boolean>>>;
/** The ticks, and which steps they cover: all five from §4.17, four from the fallback. */
interface Read {
  readonly ticks: Ticks;
  readonly keys: readonly (keyof OnboardingSteps)[];
}
type FallbackApi = SetupFallbackApi & Pick<PlannedApi, "listActions">;
const hasFallback = <T extends Partial<FallbackApi>>(api: T): api is T & FallbackApi =>
  api.listApiKeys !== undefined &&
  api.listChatIdentities !== undefined &&
  api.getPolicy !== undefined &&
  api.listActions !== undefined;

/**
 * /start's fallback reads (the key, chat and policy reads, and the first action as its action
 * watch looks for it). Any failed read: undefined, so nothing is ticked on a guess.
 */
async function readFallback(api: FallbackApi): Promise<Ticks | undefined> {
  const reads = readSetupFallback(api);
  const [key, called, chat, policy] = await Promise.all([
    reads.key,
    fromRead(api.listActions({ limit: 1 }), (page) => page.data.length > 0),
    reads.chat,
    reads.policy,
  ]);
  const checks = [key, called, chat, policy];
  if (checks.some((c) => c !== "done" && c !== "todo")) return undefined;
  return {
    agent_key: key === "done",
    agent_called: called === "done",
    chat_connected: chat === "done",
    policy_published: policy === "done",
  };
}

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
 * An API without the route (`404`) gets /start's fallback reads, so both pages tick the same
 * steps; without those reads the card is not shown at all, never "Could not check".
 */
export function OverviewSetup({
  api,
  who,
}: {
  /** The fallback reads are optional: without them a 404 shows no card. */
  api: OnboardingApi & Partial<FallbackApi> & Partial<SourceApi>;
  /**
   * `org:user` of the signed-in person (IA v2 Recommendations): each step not done can then be
   * dismissed, for this person in this org only. Without it nothing can be dismissed.
   */
  who?: string;
}) {
  const [steps, setSteps] = useState<Read | "failed" | "hidden" | undefined>(undefined);
  // The source step, only where the connector list can be read: done, not done, or (a failed
  // read) not done either, since nothing is ticked on a guess.
  const [source, setSource] = useState<boolean | undefined>(undefined);
  const [dismissed, setDismissed] = useState(() => ({ who, ids: readDismissed(who) }));
  // Another person or org: their own dismissals, never the last person's.
  const hidden = dismissed.who === who ? dismissed.ids : readDismissed(who);
  // Where the focus goes once a dismissal has rendered (WCAG 2.4.3): the pressed button is gone.
  const wrap = useRef<HTMLDivElement>(null);
  const focusNext = useRef<string | null>(null);
  useLayoutEffect(() => {
    const target = focusNext.current;
    if (target === null) return;
    focusNext.current = null;
    const el = wrap.current?.querySelector<HTMLElement>(
      target === "show" ? ".overview-setup-show" : `[data-dismiss="${target}"]`,
    );
    el?.focus();
  }, [dismissed]);
  /** `open`: the steps still offered for dismissal, in order; the focus moves to a neighbour. */
  const dismiss = (id: string, open: readonly string[]) => {
    if (who === undefined) return;
    const at = open.indexOf(id);
    focusNext.current = open[at + 1] ?? open[at - 1] ?? "show";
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
        if (live) setSteps({ ticks: s, keys: STEPS.map((step) => step.key) });
      },
      (err: unknown) => {
        if (!live) return;
        if (!onboardingNotServed(err)) setSteps("failed");
        else if (!hasFallback(api)) setSteps("hidden");
        else
          void readFallback(api).then((ticks) => {
            if (live) setSteps(ticks === undefined ? "failed" : { ticks, keys: FALLBACK_KEYS });
          });
      },
    );
    const listSources = api.listConnectorAccounts;
    if (listSources !== undefined)
      listSources().then(
        (page) => {
          if (live)
            setSource(page.data.some((a) => a.revoked_at === null && VERIFIABLE.has(a.provider)));
        },
        () => {
          if (live) setSource(false);
        },
      );
    return () => {
      live = false;
    };
  }, [api]);

  if (steps === undefined || steps === "hidden") return null;
  if (steps === "failed")
    return (
      <p className="overview-setup-failed">
        Could not check your setup. <Link to="/start">See the steps</Link>
      </p>
    );
  // The source step comes first once its read is in; without the read, the steps as before.
  if (api.listConnectorAccounts !== undefined && source === undefined) return null;
  const tracked: readonly { key: string; label: string; to: string }[] = [
    ...(source === undefined ? [] : [SOURCE]),
    ...STEPS.filter((s) => steps.keys.includes(s.key)),
  ];
  const ticks: Readonly<Record<string, boolean | undefined>> = {
    ...steps.ticks,
    [SOURCE.key]: source,
  };
  const isDone = (key: string) => ticks[key] === true;
  if (tracked.every((s) => isDone(s.key))) return null;
  // A step is hidden only while not done: once done it shows as done again.
  const shown = tracked.filter((s) => isDone(s.key) || !hidden.has(s.key));
  const hiddenCount = tracked.length - shown.length;
  const open = shown.filter((s) => !isDone(s.key)).map((s) => s.key);
  const showHidden = hiddenCount > 0 && (
    <button type="button" className="overview-setup-show" onClick={showAll}>
      {`Show ${String(hiddenCount)} hidden ${hiddenCount === 1 ? "step" : "steps"}`}
    </button>
  );
  // Every step not done is dismissed: the card goes, but the way back stays (no dead end).
  if (open.length === 0)
    return (
      <div className="overview-setup" ref={wrap}>
        <p className="overview-setup-hidden">Setup steps are hidden. {showHidden}</p>
      </div>
    );
  return (
    <div className="overview-setup" ref={wrap}>
      <Checklist
        title="Set up Levyrail"
        steps={shown.map((s) => ({
          id: s.key,
          label: s.label,
          done: isDone(s.key),
          action: (
            <>
              <Link className="go" to={s.to}>
                Start<span className="lr-visually-hidden">: {s.label}</span>
              </Link>
              {who !== undefined && (
                <button
                  type="button"
                  className="overview-setup-dismiss"
                  data-dismiss={s.key}
                  aria-label={`Dismiss: ${s.label}`}
                  title="Dismiss"
                  onClick={() => {
                    dismiss(s.key, open);
                  }}
                >
                  <Icon name="x" />
                </button>
              )}
            </>
          ),
        }))}
      />
      {showHidden}
    </div>
  );
}
