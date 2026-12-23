import { useCallback, useEffect, useState } from "react";
import type { ActionStatus } from "./levyrail-api.js";
import { noAccess, LoadFailed, NoAccess } from "./PageState.js";
import type { PlannedApi } from "./planned.js";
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
/** A refused read for good, or any other failure (which keeps its retry). */
const noAccessState = (err: unknown) => {
  const why = noAccess(err);
  return why === null
    ? ("failed" as const)
    : why === "role"
      ? ("no-role" as const)
      : ("no-scope" as const);
};

export function resultOf(a: ActionStatus): string {
  const { authorization, execution, verification } = a.status;
  if (execution === "NOT_STARTED") return authorization;
  if (execution !== "SUCCEEDED") return execution;
  if (verification === "VERIFIED" && a.evidence_level !== "verified") return "UNKNOWN";
  return verification;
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
  allHref,
  empty,
}: {
  api: Pick<PlannedApi, "listActions">;
  title: string;
  query: { authorization_status?: string };
  limit: number;
  allHref: string;
  empty: string;
}) {
  const [rows, setRows] = useState<Load>("loading");
  const status = query.authorization_status;
  const read = useCallback(() => {
    let live = true;
    setRows("loading");
    api
      .listActions({ ...(status === undefined ? {} : { authorization_status: status }), limit })
      .then(
        (page) => {
          if (live) setRows(page.data.slice(0, limit));
        },
        (err: unknown) => {
          if (live) setRows(noAccessState(err));
        },
      );
    return () => {
      live = false;
    };
  }, [api, status, limit]);
  useEffect(read, [read]);

  const waiting = status !== undefined;
  const columns: readonly Column<ActionStatus>[] = [
    {
      key: "action",
      header: "Action",
      cell: (a) => (
        <Link to={`/actions/${encodeURIComponent(a.action_id)}`} className="go" rowLink>
          {a.type}
        </Link>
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
      ? { key: "when", header: "Expires", cell: (a) => <Time at={a.expires_at} /> }
      : {
          key: "when",
          header: "Closed",
          cell: (a) => (a.closed_at === null ? "Still open" : <Time at={a.closed_at} />),
        },
  ];
  return (
    <Card title={title} actions={<Link to={allHref}>See all</Link>} padding="flush">
      {rows === "no-role" || rows === "no-scope" ? (
        <NoAccess what="the actions" reason={rows === "no-role" ? "role" : "scope"} />
      ) : rows === "failed" ? (
        <LoadFailed onRetry={read}>Could not load the actions.</LoadFailed>
      ) : (
        <Table
          caption={title}
          captionHidden
          stack
          columns={columns}
          rows={rows === "loading" ? undefined : rows}
          rowKey={(a) => a.action_id}
          loadingRows={limit}
          empty={<EmptyState message={empty} />}
        />
      )}
    </Card>
  );
}
