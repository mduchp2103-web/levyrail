import { useCallback, useEffect, useRef, useState } from "react";
import type { ActionStatus } from "./levyrail-api.js";
import type { PlannedApi } from "./planned.js";
import { Link } from "./router.js";
import { isSandboxFlag, SANDBOX } from "./SandboxNote.js";
import { EmptyState } from "./EmptyState.js";
import { FirstRunCases } from "./FirstRunCases.js";
import { noAccessState, LoadFailed, Loading, NoAccess } from "./PageState.js";
import { StatusBadge, statusLabel } from "./ui/Badge.js";
import { Time } from "./ui/Time.js";
import { Button } from "./ui/Button.js";

/** `sandbox` on the action status (ADR-014 §2.6); only `true` is a sandbox action. */
const isSandbox = (a: ActionStatus): boolean => isSandboxFlag(a.sandbox);

const STATES = [
  "PENDING",
  "AUTHORIZED",
  "DENIED",
  "REJECTED",
  "EXPIRED",
  "CANCELLED",
  "INVALIDATED",
] as const;
const PAGE = 25;

type Load = "loading" | "ready" | "failed" | "no-role" | "no-scope";

/**
 * Work queue (spec LEV-005 §3.1): the actions of the signed-in user's org, pending first. Which
 * org is never chosen here: the API takes it from the session (hard rule 2). The three status
 * axes are shown separately; none is derived from another.
 */

export function ActionQueue({ api }: { api: Pick<PlannedApi, "listActions"> }) {
  const [state, setState] = useState<string>("PENDING");
  const [site, setSite] = useState("");
  const [items, setItems] = useState<readonly ActionStatus[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [load, setLoad] = useState<Load>("loading");
  // Only the latest request may write: an answer to an earlier filter is dropped.
  const latest = useRef(0);

  const fetchPage = useCallback(
    (authorization: string, from: string | null) => {
      const mine = ++latest.current;
      setLoad("loading");
      api
        .listActions({
          ...(authorization === "" ? {} : { authorization_status: authorization }),
          limit: PAGE,
          ...(from === null ? {} : { cursor: from }),
        })
        .then(
          (page) => {
            if (mine !== latest.current) return;
            setItems((old) => {
              if (from === null) return page.data;
              // A row can come back on a later page when the list moved in between.
              const seen = new Set(old.map((a) => a.action_id));
              return [...old, ...page.data.filter((a) => !seen.has(a.action_id))];
            });
            setCursor(page.next_cursor);
            setLoad("ready");
          },
          (err: unknown) => {
            if (mine === latest.current) setLoad(noAccessState(err));
          },
        );
    },
    [api],
  );

  useEffect(() => {
    setItems([]);
    setCursor(null);
    setSite("");
    fetchPage(state, null);
  }, [fetchPage, state]);

  // A delegated action has no site; it is listed under "All" and never becomes a filter option.
  const sites = [...new Set(items.flatMap((a) => (a.site_id === null ? [] : [a.site_id])))].sort();
  const shown = site === "" ? items : items.filter((a) => a.site_id === site);
  // Loaded and nothing to show: the empty state only, never a header-only table above it.
  const empty = load === "ready" && shown.length === 0;
  // An empty pending view does not say the workspace is new: once, ask whether it has any action
  // at all (one row, any state). "unknown" while that is out; a failed check keeps the way in.
  const pendingEmpty = empty && cursor === null && state === "PENDING" && items.length === 0;
  const [anyAction, setAnyAction] = useState<"unknown" | "yes" | "no">("unknown");
  useEffect(() => {
    if (!pendingEmpty) return;
    let live = true;
    setAnyAction("unknown");
    api.listActions({ limit: 1 }).then(
      (page) => {
        if (live) setAnyAction(page.data.length > 0 ? "yes" : "no");
      },
      () => {
        if (live) setAnyAction("no");
      },
    );
    return () => {
      live = false;
    };
  }, [api, pendingEmpty]);
  // The way in (the "New here?" line and the cards): nothing at all, or nothing waiting in a
  // workspace with no action.
  const firstRun =
    empty &&
    cursor === null &&
    items.length === 0 &&
    (state === "" || (state === "PENDING" && anyAction === "no"));
  const nothingWaiting = pendingEmpty && anyAction === "yes";

  return (
    <section>
      <h1 id="approvals-title">Approvals</h1>
      {/* A phone stacks the two filters, one full-width line each (styles.css). */}
      <div className="filters">
        <label>
          State
          <select
            value={state}
            onChange={(e) => {
              setState(e.target.value);
            }}
          >
            <option value="">All</option>
            {STATES.map((s) => (
              <option key={s} value={s}>
                {statusLabel(s)}
              </option>
            ))}
          </select>
        </label>
        <label>
          Site (among the actions loaded)
          <select
            className="site-filter"
            value={site}
            onChange={(e) => {
              setSite(e.target.value);
            }}
          >
            <option value="">All</option>
            {sites.map((s) => (
              <option key={s}>{s}</option>
            ))}
          </select>
        </label>
      </div>
      {load !== "no-role" && load !== "no-scope" && shown.some(isSandbox) && (
        <p>
          Rows marked {SANDBOX} were proposed with a sandbox key. Open one to see what that means.
        </p>
      )}
      {!empty && load !== "no-role" && load !== "no-scope" && (
        // `cards`: on a phone each row is a card, each value under its column's name (data-label).
        <table role="table" className="cards" tabIndex={0} aria-labelledby="approvals-title">
          <thead role="rowgroup">
            <tr role="row">
              <th role="columnheader">Action</th>
              <th role="columnheader">Site</th>
              <th role="columnheader">Post</th>
              <th role="columnheader">Authorization</th>
              <th role="columnheader">Execution</th>
              <th role="columnheader">Verification</th>
              <th role="columnheader">Offer ends</th>
            </tr>
          </thead>
          <tbody role="rowgroup">
            {shown.map((a) => (
              <tr role="row" key={a.action_id}>
                <td role="cell" data-label="Action">
                  <Link className="go" rowLink to={`/actions/${encodeURIComponent(a.action_id)}`}>
                    {a.type}
                  </Link>
                  {isSandbox(a) && ` · ${SANDBOX}`}
                </td>
                <td role="cell" data-label="Site">
                  {a.site_id ?? "none"}
                </td>
                <td role="cell" data-label="Post">
                  {a.post_id ?? "none"}
                </td>
                <td role="cell" data-label="Authorization" data-status={a.status.authorization}>
                  {/* The state's word; the enum stays in data-status. The tone never carries the
                  meaning alone. */}
                  <StatusBadge status={a.status.authorization} />
                </td>
                <td role="cell" data-label="Execution" data-status={a.status.execution}>
                  {/* The state's word; the enum stays in data-status. The tone never carries the
                  meaning alone. */}
                  <StatusBadge status={a.status.execution} />
                </td>
                <td role="cell" data-label="Verification" data-status={a.status.verification}>
                  {/* The state's word; the enum stays in data-status. The tone never carries the
                  meaning alone. */}
                  <StatusBadge status={a.status.verification} />
                </td>
                <td role="cell" data-label="Offer ends">
                  <Time at={a.expires_at} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {load === "loading" && <Loading />}
      {(load === "no-role" || load === "no-scope") && (
        <NoAccess what="the actions" reason={load === "no-role" ? "role" : "scope"} />
      )}
      {load === "failed" && (
        <LoadFailed
          onRetry={() => {
            fetchPage(state, items.length === 0 ? null : cursor);
          }}
        >
          Could not load the actions.
        </LoadFailed>
      )}
      {nothingWaiting && (
        <EmptyState>
          <p>Nothing is waiting for a decision.</p>
        </EmptyState>
      )}
      {empty && !(pendingEmpty && anyAction !== "no") && (
        <EmptyState>
          <p>
            {cursor === null ? "No actions." : "No matching actions among those loaded so far."}
          </p>
          {firstRun && (
            // Nothing waiting (or nothing at all) points to the way in. The page opens on PENDING,
            // so an empty list does not say the workspace is new, and the API does not say whether
            // the account is: a question and a link, never a redirect.
            <p>
              New here? <Link to="/start">Get started</Link>: create an agent key and propose a
              first action.
            </p>
          )}
        </EmptyState>
      )}
      {/* The same workspace as the "New here?" line. */}
      {firstRun && <FirstRunCases />}
      {load === "ready" && cursor !== null && (
        <Button
          onClick={() => {
            fetchPage(state, cursor);
          }}
        >
          Load more
        </Button>
      )}
    </section>
  );
}
