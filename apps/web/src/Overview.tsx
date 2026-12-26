import type { OnboardingApi } from "./onboarding.js";
import { OverviewActions } from "./OverviewActions.js";
import { OverviewSetup } from "./OverviewSetup.js";
import { OverviewStats, type OverviewStatsApi } from "./OverviewStats.js";
import { ReceiptCounter, type ReceiptCounterApi } from "./ReceiptCounter.js";
import { ACTIVITY_PATH, activityOn } from "./activity-path.js";
import { APPROVALS_PATH } from "./routes.js";

export { OVERVIEW_PATH } from "./overview.js";

const hasUsage = <T extends Partial<ReceiptCounterApi>>(api: T): api is T & ReceiptCounterApi =>
  api.getUsage !== undefined;

/**
 * The Overview (redesign spec v1): the KPI row, the setup card while setup is not done, what waits
 * for a person and the latest actions. Every part reads on its own, so one failed read leaves the
 * rest standing; nothing is decided here (decisions stay on the action page).
 */
export function Overview({
  api,
  now = () => new Date(),
  who,
}: {
  api: OverviewStatsApi & OnboardingApi & Partial<ReceiptCounterApi>;
  now?: () => Date;
  /** `org:user` of the signed-in person: lets them dismiss a recommendation (OverviewSetup). */
  who?: string;
}) {
  return (
    <div className="overview">
      <h1>Overview</h1>
      {/* What the product does, for a first visit, rendered with the page so nothing below moves
          (walk 5, finding 1; C12 8023883962). */}
      <p className="lr-stat-hint overview-what">
        Approve what your agents do, check the result at the source, and keep a signed receipt.
      </p>
      <OverviewActions
        api={api}
        title="Waiting for approval"
        query={{ authorization_status: "PENDING" }}
        limit={5}
        allHref={APPROVALS_PATH}
        empty="Nothing is waiting for a decision."
      />
      {/* Direction A (C12 overview-a.html, web-v3): what waits for a person first, then the
          figures. */}
      <div className="overview-kpis">
        <OverviewStats api={api} now={now} />
        {/* The same api object, so the counter reads once, not on every render. */}
        {hasUsage(api) && <ReceiptCounter api={api} now={now} />}
      </div>
      {/* The latest, after the figures (overview-a.html). */}
      <OverviewActions
        api={api}
        title="Recent actions"
        query={{}}
        limit={5}
        allHref={activityOn() ? ACTIVITY_PATH : APPROVALS_PATH}
        empty="No actions yet."
      />
      {/* Last, as spec v1 lists it: it appears only once its read answers, so nothing below it
          can move when it does (C12, Lighthouse CLS on #1718). */}
      <OverviewSetup api={api} {...(who !== undefined ? { who } : {})} />
    </div>
  );
}
