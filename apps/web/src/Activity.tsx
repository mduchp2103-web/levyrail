import { type SyntheticEvent, useCallback, useEffect, useState } from "react";
import type { ActionStatus } from "./levyrail-api.js";
import { resultOf } from "./OverviewActions.js";
import { LoadFailed } from "./PageState.js";
import type { ActionListQuery, PlannedApi } from "./planned.js";
import { Link } from "./router.js";
import { StatusBadge } from "./ui/Badge.js";
import { Button } from "./ui/Button.js";
import { Card } from "./ui/Card.js";
import { EmptyState } from "./ui/EmptyState.js";
import { type Column, Table } from "./ui/Table.js";
import { type Tab, Tabs } from "./ui/Tabs.js";
import { Time } from "./ui/Time.js";

export { ACTIVITY_PATH } from "./activity-path.js";

const PAGE = 25;

/**
 * The four views of spec v1, each one query the list route takes (api-spec §4.8). "Failed" is a
 * run that failed (execution FAILED); a failed verification shows in All with its own pill, since
 * the route takes one value per filter.
 */
const VIEWS: readonly (Tab & { query: ActionListQuery; empty: string })[] = [
  { id: "all", label: "All", query: {}, empty: "No actions yet." },
  {
    id: "waiting",
    label: "Waiting",
    query: { authorization_status: "PENDING" },
    empty: "Nothing is waiting for a decision.",
  },
  {
    id: "verified",
    label: "Verified",
    query: { verification_status: "VERIFIED" },
    empty: "No verified actions yet.",
  },
  {
    id: "failed",
    label: "Failed",
    query: { execution_status: "FAILED" },
    empty: "No failed actions.",
  },
];

type Rows = { list: readonly ActionStatus[]; next: string | null } | "loading" | "failed";

/**
 * Activity (redesign spec v1): every action of the session's workspace, by view, newest pages
 * first as the route gives them, each row a link to its receipt. Nothing is decided here; the
 * action page binds a decision to its snapshot (hard rule 4). Counts per tab come when the API
 * gives them: none is shown rather than a guess.
 */
export function Activity({ api }: { api: Pick<PlannedApi, "listActions"> }) {
  const [view, setView] = useState("all");
  const [type, setType] = useState("");
  const [typeDraft, setTypeDraft] = useState("");
  const [rows, setRows] = useState<Rows>("loading");
  const [more, setMore] = useState<"idle" | "loading" | "failed">("idle");
  const current = VIEWS.find((v) => v.id === view) ?? VIEWS[0];
  const query = current?.query;

  const read = useCallback(() => {
    let live = true;
    setRows("loading");
    setMore("idle");
    api.listActions({ ...query, ...(type === "" ? {} : { type }), limit: PAGE }).then(
      (page) => {
        if (live) setRows({ list: page.data, next: page.next_cursor });
      },
      () => {
        if (live) setRows("failed");
      },
    );
    return () => {
      live = false;
    };
  }, [api, query, type]);
  useEffect(read, [read]);

  const loadMore = () => {
    if (typeof rows === "string" || rows.next === null) return;
    const { list, next } = rows;
    setMore("loading");
    api.listActions({ ...query, ...(type === "" ? {} : { type }), limit: PAGE, cursor: next }).then(
      (page) => {
        setRows({ list: [...list, ...page.data], next: page.next_cursor });
        setMore("idle");
      },
      () => {
        setMore("failed");
      },
    );
  };

  const filter = (e: SyntheticEvent) => {
    e.preventDefault();
    setType(typeDraft.trim());
  };

  const columns: readonly Column<ActionStatus>[] = [
    {
      key: "action",
      header: "Action",
      cell: (a) => (
        <Link to={`/actions/${encodeURIComponent(a.action_id)}/receipt`} className="go">
          {a.type}
        </Link>
      ),
    },
    {
      key: "result",
      header: "Result",
      cell: (a) => {
        const r = resultOf(a);
        return <StatusBadge status={r} label={r} />;
      },
    },
    { key: "mode", header: "Mode", cell: (a) => (a.sandbox ? "sandbox" : a.execution_mode) },
    {
      key: "closed",
      header: "Closed",
      cell: (a) => (a.closed_at === null ? "open" : <Time at={a.closed_at} />),
    },
  ];

  return (
    <div className="activity">
      <h1>Activity</h1>
      <form className="activity-filters" onSubmit={filter} aria-label="Filter actions">
        <label>
          Action type
          <input
            value={typeDraft}
            onChange={(e) => {
              setTypeDraft(e.target.value);
            }}
            placeholder="wordpress.update_post"
            spellCheck={false}
            autoComplete="off"
          />
        </label>
        <Button type="submit" variant="secondary">
          Filter
        </Button>
        {type !== "" && (
          <Button
            type="button"
            variant="ghost"
            onClick={() => {
              setTypeDraft("");
              setType("");
            }}
          >
            Clear
          </Button>
        )}
      </form>
      <Tabs label="Actions" tabs={VIEWS} selected={view} onSelect={setView}>
        <Card padding="flush">
          {rows === "failed" ? (
            <LoadFailed onRetry={read}>Could not load the actions.</LoadFailed>
          ) : (
            <Table
              caption={`${current?.label ?? "All"} actions`}
              captionHidden
              stack
              columns={columns}
              rows={rows === "loading" ? undefined : rows.list}
              rowKey={(a) => a.action_id}
              loadingRows={5}
              empty={
                <EmptyState
                  message={type === "" ? (current?.empty ?? "") : `No ${type} actions here.`}
                />
              }
            />
          )}
        </Card>
        {typeof rows !== "string" && rows.next !== null && (
          <p className="activity-more">
            <Button
              type="button"
              variant="secondary"
              onClick={loadMore}
              disabled={more === "loading"}
            >
              {more === "loading" ? "Loading…" : "Load more"}
            </Button>
          </p>
        )}
        {more === "failed" && (
          <LoadFailed onRetry={loadMore}>Could not load more actions.</LoadFailed>
        )}
      </Tabs>
    </div>
  );
}
