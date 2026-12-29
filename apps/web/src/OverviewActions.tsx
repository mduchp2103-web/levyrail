import { actionTypeWords, hasTypeWords } from "./action-type-words.js";
import type { ActionStatus } from "./levyrail-api.js";
import { noAccessState, LoadFailed, NoAccess } from "./PageState.js";
import type { PlannedApi } from "./planned.js";
import { rateLimitedLine } from "./rate-limited.js";
import { useRead } from "./read-cache.js";
import { Link } from "./router.js";
import { StatusBadge } from "./ui/Badge.js";
import { Card } from "./ui/Card.js";
import { EmptyState } from "./ui/EmptyState.js";
import { type Column, Table } from "./ui/Table.js";
import { Time } from "./ui/Time.js";

type Load = readonly ActionStatus[] | "loading" | "failed" | "no-role" | "no-scope";

/**
 * The one state a row shows (C12 O1 on #1718): the decision until the action runs, then how the
 * run went, then the verification. VERIFIED only with \`evidence_level\` "verified" behind it
 * (api-spec §4.9); anything else claimed as VERIFIED reads UNKNOWN (hard rule 6).
 */

/** Decisions after which an action never runs; one still queued was withdrawn (F8-8). */
const ENDED = new Set(["DENIED", "REJECTED", "EXPIRED", "INVALIDATED", "CANCELLED"]);

export function resultOf(a: ActionStatus): string {
  const { authorization, execution } = a.status;
  if (execution === "NOT_STARTED") return authorization;
  // Withdrawn while queued (0028): it will never run, so the decision is its result.
  if (execution === "QUEUED" && ENDED.has(authorization)) return authorization;
  if (execution !== "SUCCEEDED") return execution;
  return shownVerification(a);
}

/** The verification a list shows (hard rule 6): VERIFIED without `evidence_level` "verified" is UNKNOWN. */
export function shownVerification(a: ActionStatus): string {
  const { verification } = a.status;
  return verification === "VERIFIED" && a.evidence_level !== "verified" ? "UNKNOWN" : verification;
}

/**
 * One list of the Overview (redesign spec v1): the first few actions of a query, each a link to its
 * page. A decision is never taken here: approving needs the content and the target in full, which
 * only the action's page shows (the snapshot hash is bound there).
 */
export function OverviewActions({
  api,
  title,
  query,
  limit,
  loadingRows = limit,
  allHref,
  empty,
}: {
  api: Pick<PlannedApi, "listActions">;
  title: string;
  query: { authorization_status?: string };
  limit: number;
  /** Skeleton rows while the list loads; by default as many as the limit (R7-12-F2). */
  loadingRows?: number;
  allHref: string;
  empty: string;
}) {
  const status = query.authorization_status;
  // Through the session's read cache (web-v3): the page is held until the list lands (up to
  // HOLD_MS), so the cards below never move when it does; a revisit draws the kept list at once.
  const r = useRead(`overview-actions:${status ?? "all"}:${String(limit)}`, () =>
    api
      .listActions({ ...(status === undefined ? {} : { authorization_status: status }), limit })
      .then((page) => page.data.slice(0, limit)),
  );
  const rows: Load =
    r.kind === "loading" ? "loading" : r.kind === "failed" ? noAccessState(r.error) : r.value;
  const read = r.kind === "failed" ? r.retry : r.kind === "ready" ? r.reload : () => undefined;

  const waiting = status !== undefined;
  const columns: readonly Column<ActionStatus>[] = [
    {
      key: "action",
      header: "Action",
      cell: (a) => (
        <>
          <Link to={`/actions/${encodeURIComponent(a.action_id)}`} className="go" rowLink>
            {actionTypeWords(a.type)}
          </Link>
          {hasTypeWords(a.type) && <span className="row-type-raw">{a.type}</span>}
        </>
      ),
    },
    {
      key: "result",
      header: "Result",
      cell: (a) => {
        const r = resultOf(a);
        return <StatusBadge status={r} />;
      },
    },
    waiting
      ? {
          key: "when",
          // The header is not text, so the stacked card needs its name here (C12, ops #5).
          label: "Offer ends",
          header: (
            <span title="After this time the approval request expires and the action will not run.">
              Offer ends
            </span>
          ),
          cell: (a) => <Time at={a.expires_at} exact />,
        }
      : {
          key: "when",
          header: "Closed",
          cell: (a) => (a.closed_at === null ? "Still open" : <Time at={a.closed_at} />),
        },
  ];
  return (
    <Card
      title={title}
      actions={
        <Link to={allHref} className="go">
          See all
        </Link>
      }
      padding="flush"
    >
      {rows === "no-role" || rows === "no-scope" ? (
        <NoAccess what="the actions" reason={rows === "no-role" ? "role" : "scope"} />
      ) : rows === "failed" ? (
        <LoadFailed onRetry={read}>
          {(r.kind === "failed" && rateLimitedLine(r.error)) || "Could not load the actions."}
        </LoadFailed>
      ) : (
        <Table
          caption={title}
          captionHidden
          stack
          columns={columns}
          rows={rows === "loading" ? undefined : rows}
          rowKey={(a) => a.action_id}
          loadingRows={loadingRows}
          empty={<EmptyState message={empty} />}
        />
      )}
    </Card>
  );
}
