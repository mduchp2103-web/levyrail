import { useCallback, useEffect, useState } from "react";
import type { ActionStatus } from "./levyrail-api.js";
import { LoadFailed, Loading } from "./PageState.js";
import type { PlannedApi } from "./planned.js";
import { Link } from "./router.js";
import { StatusBadge } from "./ui/Badge.js";
import { Card } from "./ui/Card.js";
import { EmptyState } from "./ui/EmptyState.js";

type Load = readonly ActionStatus[] | "loading" | "failed";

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
        () => {
          if (live) setRows("failed");
        },
      );
    return () => {
      live = false;
    };
  }, [api, status, limit]);
  useEffect(read, [read]);

  const list = typeof rows === "string" ? undefined : rows;
  return (
    <Card title={title} actions={<Link to={allHref}>See all</Link>} padding="flush">
      {rows === "loading" && <Loading />}
      {rows === "failed" && <LoadFailed onRetry={read}>Could not load the actions.</LoadFailed>}
      {list?.length === 0 && <EmptyState message={empty} />}
      {list !== undefined && list.length > 0 && (
        <ul className="overview-actions">
          {list.map((a) => (
            <li key={a.action_id}>
              <Link to={`/actions/${encodeURIComponent(a.action_id)}`} className="go">
                {a.type}
              </Link>
              <span className="overview-actions-site">{a.site_id ?? "no site"}</span>
              {/* The API's words as given; the tone never carries the meaning alone. */}
              <StatusBadge status={a.status.authorization} label={a.status.authorization} />
              {status === undefined && (
                <StatusBadge status={a.status.verification} label={a.status.verification} />
              )}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
