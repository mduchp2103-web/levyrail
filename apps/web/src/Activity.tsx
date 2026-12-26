import { type SyntheticEvent, useCallback, useEffect, useId, useRef, useState } from "react";
import type { ActionStatus } from "./levyrail-api.js";
import { resultOf } from "./OverviewActions.js";
import { ACTIVITY_PATH } from "./activity-path.js";
import { noAccessState, LoadFailed, NoAccess } from "./PageState.js";
import type { ActionListQuery, PlannedApi } from "./planned.js";
import { ActivityVerdicts } from "./ActivityVerdicts.js";
import type { VerifiedRateApi } from "./verified-rate.js";

const hasRates = <T extends Partial<VerifiedRateApi>>(api: T): api is T & VerifiedRateApi =>
  api.verifiedRates !== undefined;
import { Link } from "./router.js";
import { StatusBadge } from "./ui/Badge.js";
import { Button } from "./ui/Button.js";
import { Card } from "./ui/Card.js";
import { EmptyState } from "./ui/EmptyState.js";
import { FirstRunCases } from "./FirstRunCases.js";
import { type Column, Table } from "./ui/Table.js";
import { type Tab, Tabs } from "./ui/Tabs.js";
import { Time } from "./ui/Time.js";

export { ACTIVITY_PATH } from "./activity-path.js";

const PAGE = 25;

/**
 * The views of spec v1, plus Needs review (second first-user walk), each one query the list route takes (api-spec §4.8). "Failed" is a
 * run that failed (execution FAILED); a failed verification shows in All with its own pill, since
 * the route takes one value per filter.
 */
const VIEWS: readonly (Tab & {
  query: ActionListQuery;
  empty: string;
  /** Names the view in the empty message of a type filter ("No waiting http.request actions."). */
  word?: string;
  /** The empty message of a type filter where a word in front does not read ("…that need review"). */
  ofType?: (type: string) => string;
  /** The table's name where "<label> actions" does not read; otherwise "<label> actions". */
  caption?: string;
})[] = [
  { id: "all", label: "All", query: {}, empty: "No actions yet." },
  {
    id: "waiting",
    word: "waiting",
    label: "Waiting",
    query: { authorization_status: "PENDING" },
    empty: "Nothing is waiting for a decision.",
  },
  {
    // An outcome nobody knows needs a person (hard rule 5): never resent, settled from the action.
    id: "review",
    label: "Needs review",
    caption: "Actions that need review",
    query: { execution_status: "UNKNOWN" },
    empty: "No action needs review.",
    ofType: (type) => `No ${type} actions that need review.`,
  },
  {
    id: "verified",
    word: "verified",
    label: "Verified",
    query: { verification_status: "VERIFIED" },
    empty: "No verified actions yet.",
  },
  {
    id: "failed",
    word: "failed",
    label: "Failed",
    query: { execution_status: "FAILED" },
    empty: "No failed actions.",
  },
];

/**
 * The view and the type filter live in the address (`/activity?view=waiting&type=http.request`),
 * so Back from a receipt and a reload come back to the same place. Only at the Activity path: the
 * page rendered anywhere else neither reads nor writes it. An unknown view or an empty type is the
 * default. Nothing but the view and the type name goes in the address.
 */
function placeOf(): { view: string; type: string } {
  if (window.location.pathname !== ACTIVITY_PATH) return { view: "all", type: "" };
  const params = new URLSearchParams(window.location.search);
  const view = params.get("view") ?? "";
  return {
    view: VIEWS.some((v) => v.id === view) ? view : "all",
    type: (params.get("type") ?? "").trim(),
  };
}

/** A filter change is no new history step: the address is replaced, so Back leaves Activity. */
function keepPlace(view: string, type: string): void {
  const { pathname, search, hash } = window.location;
  if (pathname !== ACTIVITY_PATH) return;
  const params = new URLSearchParams();
  if (view !== "all") params.set("view", view);
  if (type !== "") params.set("type", type);
  const query = params.toString();
  const next = query === "" ? "" : `?${query}`;
  if (next !== search)
    window.history.replaceState(window.history.state, "", pathname + next + hash);
}

type Rows =
  | { list: readonly ActionStatus[]; next: string | null }
  | "loading"
  | "failed"
  | "no-role"
  | "no-scope";

/**
 * Activity (redesign spec v1): every action of the session's workspace, by view, newest pages
 * first as the route gives them, each row a link to its receipt. Nothing is decided here; the
 * action page binds a decision to its snapshot (hard rule 4). Counts per tab come when the API
 * gives them: none is shown rather than a guess.
 */

export function Activity({
  api,
  now = () => new Date(),
}: {
  api: Pick<PlannedApi, "listActions"> & Partial<VerifiedRateApi>;
  now?: () => Date;
}) {
  const [start] = useState(placeOf);
  const [view, setView] = useState(start.view);
  const [type, setType] = useState(start.type);
  const [typeDraft, setTypeDraft] = useState(start.type);
  // Clear goes away when pressed, so the field it emptied takes the focus (walk 11, finding 1).
  const typeField = useRef<HTMLInputElement>(null);
  const [rows, setRows] = useState<Rows>("loading");
  const [more, setMore] = useState<"idle" | "loading" | "failed">("idle");
  // The types seen in reads made without a type filter (any tab), offered by the filter: they stay
  // while a filter is on, so a wrong guess still shows the choices (C12 S1 on #2055). Kept per
  // api, so another workspace's types are never offered.
  const [seen, setSeen] = useState<{ api: unknown; types: readonly string[] }>({ api, types: [] });
  const remember = (list: readonly ActionStatus[]) => {
    setSeen((s) => ({
      api,
      types: [...new Set([...(s.api === api ? s.types : []), ...list.map((a) => a.type)])],
    }));
  };
  const current = VIEWS.find((v) => v.id === view) ?? VIEWS[0];
  const query = current?.query;

  // One generation per view: a tab, a filter, Clear or a retry starts a new one, and an answer
  // of an older one (a late first page or a late next page) is dropped, never shown under the
  // new view (C9 S1 on #1745).
  const generation = useRef(0);
  // An answer that lands after the page has gone is dropped: setting state then reaches for a
  // window that may be gone (as ApiKeys, C11 run 51778758381).
  useEffect(
    () => () => {
      generation.current++;
    },
    [],
  );
  const read = useCallback(() => {
    const g = ++generation.current;
    setRows("loading");
    setMore("idle");
    api.listActions({ ...query, ...(type === "" ? {} : { type }), limit: PAGE }).then(
      (page) => {
        if (g !== generation.current) return;
        setRows({ list: page.data, next: page.next_cursor });
        if (type === "") remember(page.data);
      },
      (err: unknown) => {
        if (g === generation.current) setRows(noAccessState(err));
      },
    );
  }, [api, query, type]);
  useEffect(read, [read]);
  useEffect(() => {
    keepPlace(view, type);
  }, [view, type]);

  const loadMore = () => {
    if (typeof rows === "string" || rows.next === null) return;
    const g = generation.current;
    setMore("loading");
    api
      .listActions({ ...query, ...(type === "" ? {} : { type }), limit: PAGE, cursor: rows.next })
      .then(
        (page) => {
          if (g !== generation.current) return;
          setRows((r) =>
            typeof r === "string" ? r : { list: [...r.list, ...page.data], next: page.next_cursor },
          );
          if (type === "") remember(page.data);
          setMore("idle");
        },
        (err: unknown) => {
          if (g !== generation.current) return;
          // A later page refused for good: the role can not see the list, so none of it stays.
          const state = noAccessState(err);
          if (state === "failed") setMore("failed");
          else {
            setMore("idle");
            setRows(state);
          }
        },
      );
  };

  const filter = (e: SyntheticEvent) => {
    e.preventDefault();
    setType(typeDraft.trim());
  };

  // The types of the actions on the page, offered by the filter (fourth first-user walk): only
  // what this workspace's list returned, never a fixed example it may not have.
  const types = [
    ...new Set([
      ...(seen.api === api ? seen.types : []),
      ...(typeof rows === "string" ? [] : rows.list.map((a) => a.type)),
    ]),
  ].sort();

  // A filter's result, said to a screen reader (walk 11, finding 3; C9's words, 8035440440 and
  // 8036056705). A count is "so far" while Load more is offered; an empty result has the same
  // words in every view, true in each, and not a copy of the view's own empty message.
  const hintId = useId();
  const shownCount = typeof rows === "string" ? null : rows.list.length;
  const filterStatus =
    type === "" || typeof rows === "string" || shownCount === null
      ? ""
      : shownCount === 0
        ? `No actions named ${type} in this view.`
        : `${String(shownCount)} ${shownCount === 1 ? "action" : "actions"}${
            rows.next === null ? "" : " so far. Load more shows the rest."
          }`;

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
    { key: "mode", header: "Mode", cell: (a) => (a.sandbox ? "sandbox" : a.execution_mode) },
    {
      key: "closed",
      header: "Closed",
      cell: (a) => (a.closed_at === null ? "Still open" : <Time at={a.closed_at} />),
    },
  ];

  return (
    <div className="activity">
      <h1>Activity</h1>
      {hasRates(api) && <ActivityVerdicts api={api} now={now} />}
      <form className="activity-filters" onSubmit={filter} aria-label="Filter actions">
        <label>
          Action type
          <input
            ref={typeField}
            value={typeDraft}
            onChange={(e) => {
              setTypeDraft(e.target.value);
            }}
            list="activity-types"
            aria-describedby={hintId}
            placeholder={types[0]}
            spellCheck={false}
            autoComplete="off"
          />
          <datalist id="activity-types">
            {types.map((t) => (
              <option key={t} value={t} />
            ))}
          </datalist>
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
              typeField.current?.focus();
            }}
          >
            Clear
          </Button>
        )}
        {/* Outside the label, so it describes the field without becoming part of its name. */}
        <p id={hintId} className="lr-stat-hint activity-type-hint">
          {types[0] === undefined
            ? "Type the full action name."
            : `Type the full action name, such as ${types[0]}.`}
        </p>
      </form>
      <p role="status" className="lr-visually-hidden">
        {filterStatus}
      </p>
      <Tabs label="Actions" tabs={VIEWS} selected={view} onSelect={setView}>
        <Card padding="flush">
          {rows === "no-role" || rows === "no-scope" ? (
            <NoAccess what="the actions" reason={rows === "no-role" ? "role" : "scope"} />
          ) : rows === "failed" ? (
            <LoadFailed onRetry={read}>Could not load the actions.</LoadFailed>
          ) : (
            <Table
              caption={current?.caption ?? `${current?.label ?? "All"} actions`}
              captionHidden
              stack
              columns={columns}
              rows={rows === "loading" ? undefined : rows.list}
              rowKey={(a) => a.action_id}
              loadingRows={5}
              empty={
                <EmptyState
                  message={
                    type === ""
                      ? (current?.empty ?? "")
                      : current?.ofType !== undefined
                        ? current.ofType(type)
                        : current?.word === undefined
                          ? `No ${type} actions here.`
                          : `No ${current.word} ${type} actions.`
                  }
                />
              }
            />
          )}
          {/* What the Mode column means, said once under the table (walk 4, finding 8); only where
          the column is, with rows in it (C7 S1 on #2068). */}
          {typeof rows !== "string" && rows.list.length > 0 && (
            <p className="lr-stat-hint activity-mode-help">
              Mode: <strong>delegated</strong> means your own agent ran the action and reported the
              result; <strong>managed</strong> means Levyrail ran it; <strong>sandbox</strong> is a
              test action, not signed.
            </p>
          )}
        </Card>
        {/* No actions at all, on the unfiltered view: a new workspace, shown what it can do. */}
        {view === "all" &&
          type === "" &&
          typeof rows !== "string" &&
          rows.list.length === 0 &&
          rows.next === null && <FirstRunCases />}
        {typeof rows !== "string" && rows.next !== null && more !== "failed" && (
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
